-- Custom SQL migration file, put your code below! --
-- Keep timestamp revisions aligned with API exports and advance re-created
-- documents beyond their most recent outbox tombstone.
CREATE OR REPLACE FUNCTION advance_rag_source_updated_at() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
	old_content jsonb;
	new_content jsonb;
	source_type text;
	resource_id text;
	last_revision timestamptz;
BEGIN
	IF TG_TABLE_NAME = 'projects' THEN
		source_type := 'project';
		resource_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.slug ELSE NEW.slug END;
	ELSIF TG_TABLE_NAME = 'knowledge_docs' THEN
		source_type := 'knowledge';
		resource_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
	ELSIF TG_TABLE_NAME = 'BlogLink' THEN
		source_type := 'blog';
		resource_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
	ELSE
		RAISE EXCEPTION 'Unsupported RAG source table: %', TG_TABLE_NAME;
	END IF;

	IF TG_OP = 'INSERT' THEN
		SELECT max((payload->>'sourceRevision')::timestamptz)
		INTO last_revision
		FROM public.integration_outbox
		WHERE payload->>'sourceType' = source_type
			AND payload->>'documentId' = resource_id
			AND payload->>'sourceRevision' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[ T]';
		IF last_revision IS NOT NULL THEN
			NEW."updatedAt" := GREATEST(
				NEW."updatedAt",
				clock_timestamp()::timestamp,
				(last_revision + interval '1 millisecond')::timestamp
			);
		END IF;
		RETURN NEW;
	END IF;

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
	IF old_content IS DISTINCT FROM new_content THEN
		NEW."updatedAt" := GREATEST(clock_timestamp()::timestamp, OLD."updatedAt" + interval '1 millisecond');
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER projects_rag_source_revision ON "projects";
--> statement-breakpoint
CREATE TRIGGER projects_rag_source_revision BEFORE INSERT OR UPDATE ON "projects" FOR EACH ROW EXECUTE FUNCTION advance_rag_source_updated_at();
--> statement-breakpoint
DROP TRIGGER knowledge_docs_rag_source_revision ON "knowledge_docs";
--> statement-breakpoint
CREATE TRIGGER knowledge_docs_rag_source_revision BEFORE INSERT OR UPDATE ON "knowledge_docs" FOR EACH ROW EXECUTE FUNCTION advance_rag_source_updated_at();
--> statement-breakpoint
DROP TRIGGER blog_links_rag_source_revision ON "BlogLink";
--> statement-breakpoint
CREATE TRIGGER blog_links_rag_source_revision BEFORE INSERT OR UPDATE ON "BlogLink" FOR EACH ROW EXECUTE FUNCTION advance_rag_source_updated_at();
