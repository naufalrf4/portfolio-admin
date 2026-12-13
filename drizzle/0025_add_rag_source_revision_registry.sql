SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- Created and dropped in the migration transaction so the owner needs no TEMP grant.
CREATE FUNCTION public.try_rag_revision_0025(revision_text text) RETURNS timestamptz
LANGUAGE plpgsql
STRICT
SET search_path = pg_catalog
AS $$
BEGIN
	RETURN revision_text::timestamptz;
EXCEPTION
	WHEN data_exception THEN
		RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TABLE "rag_source_revisions" (
	"source_type" text NOT NULL,
	"source_ref" text NOT NULL,
	"source_revision" timestamp(3) with time zone NOT NULL,
	CONSTRAINT "rag_source_revisions_source_type_source_ref_pk" PRIMARY KEY("source_type","source_ref")
);
--> statement-breakpoint
-- Serialize source changes while the revision registry is bootstrapped.
LOCK TABLE public.projects, public.knowledge_docs, public."BlogLink" IN SHARE MODE;
--> statement-breakpoint
LOCK TABLE public.integration_outbox IN SHARE MODE;
--> statement-breakpoint
LOCK TABLE rag.documents IN SHARE MODE;
--> statement-breakpoint
WITH revisions AS (
	SELECT outbox.payload->>'sourceType' AS source_type,
		outbox.payload->>'documentId' AS source_ref,
		parsed.source_revision
	FROM public.integration_outbox AS outbox
	CROSS JOIN LATERAL (
		SELECT public.try_rag_revision_0025(outbox.payload->>'sourceRevision') AS source_revision
	) AS parsed
	WHERE outbox.event_type = 'rag'
		AND outbox.payload->>'sourceType' IN ('project', 'knowledge', 'blog')
		AND outbox.payload->>'documentId' IS NOT NULL
		AND outbox.payload->>'sourceRevision' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[ T]'
		AND parsed.source_revision IS NOT NULL
		AND isfinite(parsed.source_revision)
	UNION ALL
	SELECT source_type, source_ref, source_revision
	FROM rag.documents
	WHERE source_type IN ('project', 'knowledge', 'blog')
		AND isfinite(source_revision)
	UNION ALL
	SELECT 'project', slug, "updatedAt" FROM public.projects WHERE isfinite("updatedAt")
	UNION ALL
	SELECT 'knowledge', id, "updatedAt" FROM public.knowledge_docs WHERE isfinite("updatedAt")
	UNION ALL
	SELECT 'blog', id, "updatedAt" FROM public."BlogLink" WHERE isfinite("updatedAt")
), latest AS (
	SELECT source_type, source_ref, max(source_revision) AS source_revision
	FROM revisions
	GROUP BY source_type, source_ref
)
INSERT INTO public.rag_source_revisions (source_type, source_ref, source_revision)
SELECT source_type, source_ref, source_revision FROM latest
ON CONFLICT (source_type, source_ref) DO UPDATE
SET source_revision = GREATEST(public.rag_source_revisions.source_revision, EXCLUDED.source_revision);
--> statement-breakpoint
DROP FUNCTION public.try_rag_revision_0025(text);
--> statement-breakpoint
LOCK TABLE public.projects, public.knowledge_docs, public."BlogLink" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
REVOKE ALL ON TABLE public.rag_source_revisions FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.advance_rag_source_revision(
	requested_source_type text,
	requested_source_ref text,
	candidate_revision timestamptz
) RETURNS timestamptz
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
	INSERT INTO public.rag_source_revisions (source_type, source_ref, source_revision)
	VALUES (requested_source_type, requested_source_ref, candidate_revision)
	ON CONFLICT (source_type, source_ref) DO UPDATE
	SET source_revision = GREATEST(
		EXCLUDED.source_revision,
		public.rag_source_revisions.source_revision + interval '1 millisecond'
	)
	RETURNING source_revision
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.advance_rag_source_revision(text, text, timestamptz) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION advance_rag_source_updated_at() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
	source_type text;
	old_ref text;
	new_ref text;
	old_content jsonb;
	new_content jsonb;
	new_revision timestamptz;
BEGIN
	CASE TG_TABLE_NAME
		WHEN 'projects' THEN
			source_type := 'project';
			IF TG_OP <> 'INSERT' THEN old_ref := OLD.slug; END IF;
			IF TG_OP <> 'DELETE' THEN new_ref := NEW.slug; END IF;
		WHEN 'knowledge_docs' THEN
			source_type := 'knowledge';
			IF TG_OP <> 'INSERT' THEN old_ref := OLD.id; END IF;
			IF TG_OP <> 'DELETE' THEN new_ref := NEW.id; END IF;
		WHEN 'BlogLink' THEN
			source_type := 'blog';
			IF TG_OP <> 'INSERT' THEN old_ref := OLD.id; END IF;
			IF TG_OP <> 'DELETE' THEN new_ref := NEW.id; END IF;
		ELSE
			RAISE EXCEPTION 'Unsupported RAG source table: %', TG_TABLE_NAME;
	END CASE;

	IF TG_OP = 'DELETE' THEN
		PERFORM public.advance_rag_source_revision(
			source_type,
			old_ref,
			GREATEST(clock_timestamp(), OLD."updatedAt" + interval '1 millisecond')
		);
		RETURN OLD;
	END IF;

	IF TG_OP = 'UPDATE' THEN
		IF TG_TABLE_NAME = 'knowledge_docs' THEN
			old_content := to_jsonb(OLD) - 'updatedAt' - 'updated_at' - 'indexed';
			new_content := to_jsonb(NEW) - 'updatedAt' - 'updated_at' - 'indexed';
		ELSIF TG_TABLE_NAME = 'BlogLink' THEN
			old_content := to_jsonb(OLD) - 'updatedAt' - 'updated_at' - 'order';
			new_content := to_jsonb(NEW) - 'updatedAt' - 'updated_at' - 'order';
		ELSE
			old_content := to_jsonb(OLD) - 'updatedAt' - 'updated_at' - 'order';
			new_content := to_jsonb(NEW) - 'updatedAt' - 'updated_at' - 'order';
		END IF;
		IF old_content IS NOT DISTINCT FROM new_content THEN
			NEW."updatedAt" := OLD."updatedAt";
			RETURN NEW;
		END IF;
	END IF;

	IF TG_OP = 'UPDATE' AND source_type = 'project' AND old_ref <> new_ref THEN
		PERFORM public.advance_rag_source_revision(
			source_type,
			old_ref,
			GREATEST(clock_timestamp(), OLD."updatedAt" + interval '1 millisecond')
		);
	END IF;

	new_revision := public.advance_rag_source_revision(
		source_type,
		new_ref,
		GREATEST(
			clock_timestamp(),
			NEW."updatedAt",
			CASE WHEN TG_OP = 'UPDATE'
				THEN OLD."updatedAt" + interval '1 millisecond'
				ELSE '-infinity'::timestamptz
			END
		)
	);
	NEW."updatedAt" := new_revision;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER projects_rag_source_revision ON public.projects;
--> statement-breakpoint
CREATE TRIGGER projects_rag_source_revision BEFORE INSERT OR UPDATE OR DELETE ON public.projects FOR EACH ROW EXECUTE FUNCTION advance_rag_source_updated_at();
--> statement-breakpoint
DROP TRIGGER knowledge_docs_rag_source_revision ON public.knowledge_docs;
--> statement-breakpoint
CREATE TRIGGER knowledge_docs_rag_source_revision BEFORE INSERT OR UPDATE OR DELETE ON public.knowledge_docs FOR EACH ROW EXECUTE FUNCTION advance_rag_source_updated_at();
--> statement-breakpoint
DROP TRIGGER blog_links_rag_source_revision ON public."BlogLink";
--> statement-breakpoint
CREATE TRIGGER blog_links_rag_source_revision BEFORE INSERT OR UPDATE OR DELETE ON public."BlogLink" FOR EACH ROW EXECUTE FUNCTION advance_rag_source_updated_at();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION enqueue_rag_content_change() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
	resource_type text;
	resource_id text;
	old_ref text;
	new_ref text;
	resource_revision timestamp with time zone;
	delete_revision timestamp with time zone;
	resource_type_name text;
	is_visible boolean;
	event_id text := gen_random_uuid()::text;
	delete_event_id text;
	event_key text;
	delete_event_key text;
BEGIN
	IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'knowledge_docs'
		AND (to_jsonb(NEW) - 'updatedAt' - 'updated_at' - 'indexed') = (to_jsonb(OLD) - 'updatedAt' - 'updated_at' - 'indexed')
	THEN RETURN NEW; END IF;
	IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'BlogLink'
		AND (to_jsonb(NEW) - 'updatedAt' - 'updated_at' - 'order') = (to_jsonb(OLD) - 'updatedAt' - 'updated_at' - 'order')
	THEN RETURN NEW; END IF;
	IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'projects'
		AND (to_jsonb(NEW) - 'updatedAt' - 'updated_at' - 'order') = (to_jsonb(OLD) - 'updatedAt' - 'updated_at' - 'order')
	THEN RETURN NEW; END IF;
	CASE TG_TABLE_NAME
		WHEN 'projects' THEN
			resource_type := 'project';
			IF TG_OP <> 'INSERT' THEN old_ref := OLD.slug; END IF;
			IF TG_OP <> 'DELETE' THEN new_ref := NEW.slug; END IF;
			resource_id := CASE WHEN TG_OP = 'DELETE' THEN old_ref ELSE new_ref END;
			resource_type_name := 'project'; is_visible := CASE WHEN TG_OP = 'DELETE' THEN false ELSE NEW.visible END;
		WHEN 'knowledge_docs' THEN
			resource_type := 'knowledge';
			IF TG_OP <> 'INSERT' THEN old_ref := OLD.id; END IF;
			IF TG_OP <> 'DELETE' THEN new_ref := NEW.id; END IF;
			resource_id := CASE WHEN TG_OP = 'DELETE' THEN old_ref ELSE new_ref END;
			resource_type_name := 'knowledge'; is_visible := TG_OP <> 'DELETE';
		WHEN 'BlogLink' THEN
			resource_type := 'blog';
			IF TG_OP <> 'INSERT' THEN old_ref := OLD.id; END IF;
			IF TG_OP <> 'DELETE' THEN new_ref := NEW.id; END IF;
			resource_id := CASE WHEN TG_OP = 'DELETE' THEN old_ref ELSE new_ref END;
			resource_type_name := 'blog'; is_visible := CASE WHEN TG_OP = 'DELETE' THEN false ELSE NEW.visible END;
		ELSE
			IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
			RETURN NEW;
	END CASE;
	SELECT source_revision INTO resource_revision
	FROM public.rag_source_revisions
	WHERE source_type = resource_type_name AND source_ref = resource_id;
	IF resource_revision IS NULL THEN
		RAISE EXCEPTION 'Missing RAG source revision for %:%', resource_type_name, resource_id;
	END IF;
	IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'projects' AND old_ref <> new_ref THEN
		SELECT source_revision INTO delete_revision
		FROM public.rag_source_revisions
		WHERE source_type = 'project' AND source_ref = old_ref;
		IF delete_revision IS NULL THEN
			RAISE EXCEPTION 'Missing RAG source revision for project:%', old_ref;
		END IF;
		delete_event_id := gen_random_uuid()::text;
		delete_event_key := 'rag:' || delete_event_id;
		INSERT INTO public.integration_outbox (id, event_type, idempotency_key, payload)
		VALUES (
			delete_event_id, 'rag', delete_event_key,
			jsonb_build_object('kind', 'rag', 'type', 'delete', 'documentId', old_ref,
				'sourceType', 'project', 'sourceRevision', delete_revision::text,
				'idempotencyKey', delete_event_key)
		);
	END IF;
	event_key := 'rag:' || event_id;
	INSERT INTO public.integration_outbox (id, event_type, idempotency_key, payload)
	VALUES (
		event_id, 'rag', event_key,
		jsonb_build_object(
			'kind', 'rag', 'type', CASE WHEN is_visible THEN resource_type ELSE 'delete' END,
			'documentId', resource_id, 'sourceType', resource_type_name,
			'sourceRevision', resource_revision::text, 'idempotencyKey', event_key
		)
	);
	IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
	RETURN NEW;
END;
$$;
