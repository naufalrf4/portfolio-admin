-- Run as each runtime role after restoring its normal grants. No writes.
DO $$
DECLARE
	fn regprocedure;
BEGIN
	FOREACH fn IN ARRAY ARRAY[
		'public.advance_rag_source_revision(text,text,timestamptz)'::regprocedure,
		'public.advance_rag_source_updated_at()'::regprocedure,
		'public.enqueue_rag_content_change()'::regprocedure
	] LOOP
		IF has_function_privilege(current_user, fn, 'EXECUTE') THEN
			RAISE EXCEPTION 'Runtime role % can execute %', current_user, fn;
		END IF;
	END LOOP;

	IF has_table_privilege(current_user, 'public.rag_source_revisions', 'DELETE, TRUNCATE, TRIGGER')
		OR has_any_column_privilege(current_user, 'public.rag_source_revisions', 'INSERT, UPDATE') THEN
		RAISE EXCEPTION 'Runtime role % can modify the revision registry', current_user;
	END IF;

	IF EXISTS (
		SELECT 1
		FROM (VALUES ('public.projects'::regclass), ('public.knowledge_docs'::regclass),
		             ('public."BlogLink"'::regclass)) AS source(rel)
		CROSS JOIN (VALUES ('public.advance_rag_source_updated_at()'::regprocedure, 31),
		                   ('public.enqueue_rag_content_change()'::regprocedure, 29)) AS expected(fn, trigger_type)
		WHERE NOT EXISTS (
			SELECT 1 FROM pg_catalog.pg_trigger
			WHERE tgrelid = source.rel AND tgfoid = expected.fn
				-- Row triggers for INSERT, UPDATE and DELETE, respectively BEFORE and AFTER.
				AND tgtype = expected.trigger_type AND tgenabled IN ('O', 'A')
		)
	) THEN
		RAISE EXCEPTION 'A source revision or outbox trigger is missing, disabled or misconfigured';
	END IF;
END;
$$;
