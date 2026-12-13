SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
LOCK TABLE public.projects, public.knowledge_docs, public."BlogLink" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
-- Preserve the owner and the EXECUTE revocations from 0026 on both functions.
CREATE OR REPLACE FUNCTION public.advance_rag_source_updated_at() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
	source_type text;
	old_ref text;
	new_ref text;
	ignored_fields text[];
	deleted_at timestamptz;
	event_id text;
BEGIN
	CASE TG_TABLE_NAME
		WHEN 'projects' THEN
			source_type := 'project';
			IF TG_OP <> 'INSERT' THEN old_ref := OLD.slug; END IF;
			IF TG_OP <> 'DELETE' THEN new_ref := NEW.slug; END IF;
		WHEN 'knowledge_docs', 'BlogLink' THEN
			source_type := CASE TG_TABLE_NAME WHEN 'knowledge_docs' THEN 'knowledge' ELSE 'blog' END;
			IF TG_OP <> 'INSERT' THEN old_ref := OLD.id; END IF;
			IF TG_OP <> 'DELETE' THEN new_ref := NEW.id; END IF;
		ELSE
			RAISE EXCEPTION 'Unsupported RAG source table: %', TG_TABLE_NAME;
	END CASE;

	IF TG_OP = 'UPDATE' THEN
		ignored_fields := ARRAY['updatedAt', 'updated_at',
			CASE WHEN source_type = 'knowledge' THEN 'indexed' ELSE 'order' END];
		IF (to_jsonb(OLD) - ignored_fields) IS NOT DISTINCT FROM (to_jsonb(NEW) - ignored_fields) THEN
			NEW."updatedAt" := OLD."updatedAt";
			RETURN NEW;
		END IF;
	END IF;

	-- A later row in the same statement may reuse the key before AFTER triggers run.
	-- Persist the tombstone in this transaction at the point of allocation.
	IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND old_ref <> new_ref) THEN
		deleted_at := public.advance_rag_source_revision(
			source_type, old_ref, GREATEST(clock_timestamp(), OLD."updatedAt" + interval '1 millisecond')
		);
		event_id := gen_random_uuid()::text;
		INSERT INTO public.integration_outbox (id, event_type, idempotency_key, payload)
		VALUES (event_id, 'rag', 'rag:' || event_id, jsonb_build_object(
			'kind', 'rag', 'type', 'delete', 'documentId', old_ref, 'sourceType', source_type,
			'sourceRevision', to_char(deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
			'idempotencyKey', 'rag:' || event_id
		));
		IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
	END IF;

	NEW."updatedAt" := public.advance_rag_source_revision(
		source_type, new_ref, GREATEST(
			clock_timestamp(), NEW."updatedAt",
			CASE WHEN TG_OP = 'UPDATE' THEN OLD."updatedAt" + interval '1 millisecond' END
		)
	);
	RETURN NEW;
END;
$$;
--> statement-breakpoint
-- BEFORE INSERT also fires for skipped ON CONFLICT candidates. Publish only
-- successful writes, using the stored row image instead of the registry head.
CREATE OR REPLACE FUNCTION public.enqueue_rag_content_change() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
	source_type text;
	source_ref text;
	is_visible boolean;
	event_id text;
BEGIN
	IF TG_OP = 'UPDATE' AND OLD."updatedAt" IS NOT DISTINCT FROM NEW."updatedAt" THEN
		RETURN NEW;
	END IF;

	CASE TG_TABLE_NAME
		WHEN 'projects' THEN
			source_type := 'project'; source_ref := NEW.slug; is_visible := NEW.visible;
		WHEN 'knowledge_docs' THEN
			source_type := 'knowledge'; source_ref := NEW.id; is_visible := true;
		WHEN 'BlogLink' THEN
			source_type := 'blog'; source_ref := NEW.id; is_visible := NEW.visible;
		ELSE
			RAISE EXCEPTION 'Unsupported RAG source table: %', TG_TABLE_NAME;
	END CASE;

	event_id := gen_random_uuid()::text;
	INSERT INTO public.integration_outbox (id, event_type, idempotency_key, payload)
	VALUES (event_id, 'rag', 'rag:' || event_id, jsonb_build_object(
		'kind', 'rag', 'type', CASE WHEN is_visible THEN source_type ELSE 'delete' END,
		'documentId', source_ref, 'sourceType', source_type,
		'sourceRevision', to_char(NEW."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
		'idempotencyKey', 'rag:' || event_id
	));
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER projects_rag_outbox AFTER INSERT OR UPDATE ON public.projects FOR EACH ROW EXECUTE FUNCTION public.enqueue_rag_content_change();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER knowledge_docs_rag_outbox AFTER INSERT OR UPDATE ON public.knowledge_docs FOR EACH ROW EXECUTE FUNCTION public.enqueue_rag_content_change();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER blog_links_rag_outbox AFTER INSERT OR UPDATE ON public."BlogLink" FOR EACH ROW EXECUTE FUNCTION public.enqueue_rag_content_change();
