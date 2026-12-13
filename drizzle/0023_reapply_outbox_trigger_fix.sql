-- Custom SQL migration file, put your code below! --
-- Reapply the trigger function for databases that already recorded 0019 before
-- the slug-rename idempotency fix was added to that migration.
CREATE OR REPLACE FUNCTION advance_rag_source_updated_at() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
	old_content jsonb;
	new_content jsonb;
BEGIN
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
CREATE TRIGGER projects_rag_source_revision BEFORE UPDATE ON "projects" FOR EACH ROW EXECUTE FUNCTION advance_rag_source_updated_at();
--> statement-breakpoint
CREATE TRIGGER knowledge_docs_rag_source_revision BEFORE UPDATE ON "knowledge_docs" FOR EACH ROW EXECUTE FUNCTION advance_rag_source_updated_at();
--> statement-breakpoint
CREATE TRIGGER blog_links_rag_source_revision BEFORE UPDATE ON "BlogLink" FOR EACH ROW EXECUTE FUNCTION advance_rag_source_updated_at();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION enqueue_rag_content_change() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
	resource_type text;
	resource_id text;
	resource_revision timestamp with time zone;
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
			resource_type := 'project'; resource_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.slug ELSE NEW.slug END;
			resource_type_name := 'project'; is_visible := CASE WHEN TG_OP = 'DELETE' THEN false ELSE NEW.visible END;
		WHEN 'knowledge_docs' THEN
			resource_type := 'knowledge'; resource_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
			resource_type_name := 'knowledge'; is_visible := TG_OP <> 'DELETE';
		WHEN 'BlogLink' THEN
			resource_type := 'blog'; resource_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
			resource_type_name := 'blog'; is_visible := CASE WHEN TG_OP = 'DELETE' THEN false ELSE NEW.visible END;
		ELSE
			IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
			RETURN NEW;
	END CASE;
	IF TG_OP = 'DELETE' THEN
		resource_revision := GREATEST(clock_timestamp(), OLD."updatedAt"::timestamptz + interval '1 millisecond');
	ELSE
		resource_revision := NEW."updatedAt"::timestamptz;
	END IF;
	IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'projects' THEN
		IF OLD.slug <> NEW.slug THEN
			delete_event_id := gen_random_uuid()::text;
			delete_event_key := 'rag:' || delete_event_id;
			INSERT INTO public.integration_outbox (id, event_type, idempotency_key, payload)
			VALUES (
				delete_event_id, 'rag', delete_event_key,
				jsonb_build_object('kind', 'rag', 'type', 'delete', 'documentId', OLD.slug,
					'sourceType', 'project', 'sourceRevision', resource_revision::text,
					'idempotencyKey', delete_event_key)
			);
		END IF;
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
