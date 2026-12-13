SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
LOCK TABLE public.projects, public.knowledge_docs, public."BlogLink" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
CREATE INDEX "integration_outbox_lease_expiry_idx" ON public."integration_outbox" USING btree ("lease_expires_at") WHERE "integration_outbox"."status" = 'processing';
--> statement-breakpoint
ALTER TABLE public."rag_source_revisions" ADD CONSTRAINT "rag_source_revisions_finite" CHECK (isfinite("rag_source_revisions"."source_revision"));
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
	-- Reject new invalid values. Existing legacy rows still need a way to be
	-- updated or deleted, even when their old timestamp is infinite.
	IF TG_OP <> 'DELETE' AND NOT isfinite(NEW."updatedAt") THEN
		IF TG_OP = 'INSERT' OR NEW."updatedAt" IS DISTINCT FROM OLD."updatedAt" THEN
			RAISE EXCEPTION 'Source updatedAt must be finite' USING ERRCODE = '22008';
		END IF;
		NEW."updatedAt" := clock_timestamp();
	END IF;

	-- DELETE/UPDATE already own the row before entering this trigger. An
	-- INSERT ... ON CONFLICT must take the same lock before the registry.
	IF TG_OP = 'INSERT' THEN
		CASE TG_TABLE_NAME
			WHEN 'projects' THEN
				PERFORM 1 FROM public.projects WHERE slug = NEW.slug OR id = NEW.id ORDER BY id FOR UPDATE;
			WHEN 'knowledge_docs' THEN
				PERFORM 1 FROM public.knowledge_docs WHERE id = NEW.id OR filename = NEW.filename ORDER BY id FOR UPDATE;
			WHEN 'BlogLink' THEN
				PERFORM 1 FROM public."BlogLink" WHERE id = NEW.id FOR UPDATE;
			ELSE
				RAISE EXCEPTION 'Unsupported RAG source table: %', TG_TABLE_NAME;
		END CASE;
	END IF;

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

	IF TG_OP = 'UPDATE' AND isfinite(OLD."updatedAt") THEN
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
			source_type, old_ref, GREATEST(clock_timestamp(),
				CASE WHEN isfinite(OLD."updatedAt") THEN OLD."updatedAt" + interval '1 millisecond' END)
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
			CASE WHEN TG_OP = 'UPDATE' AND isfinite(OLD."updatedAt") THEN OLD."updatedAt" + interval '1 millisecond' END
		)
	);
	RETURN NEW;
END;
$$;
