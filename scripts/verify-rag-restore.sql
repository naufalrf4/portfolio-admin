-- Run as each runtime login. db:verify also checks both roles by name as the owner.
DO $$
DECLARE
	fn regprocedure;
	runtime_role text := coalesce(nullif(current_setting('portfolio.checked_role', true), ''), current_user);
	runtime_kind text := current_setting('portfolio.runtime', true);
BEGIN
	IF runtime_kind IS NULL OR runtime_kind NOT IN ('admin', 'rag') THEN
		RAISE EXCEPTION 'Set portfolio.runtime to admin or rag';
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname::text = runtime_role AND rolcanlogin) THEN
		RAISE EXCEPTION 'Unknown or non-login runtime role %', runtime_role;
	END IF;
	IF runtime_role <> current_user AND NOT EXISTS (
		SELECT 1 FROM pg_class WHERE oid = 'public.rag_source_revisions'::regclass
			AND pg_has_role(current_user, relowner, 'USAGE')
	) THEN
		RAISE EXCEPTION 'Only the migration owner can verify another role';
	END IF;
	FOREACH fn IN ARRAY ARRAY[
		'public.advance_rag_source_revision(text,text,timestamptz)'::regprocedure,
		'public.advance_rag_source_updated_at()'::regprocedure,
		'public.enqueue_rag_content_change()'::regprocedure
	] LOOP
		IF has_function_privilege(runtime_role, fn, 'EXECUTE') THEN
			RAISE EXCEPTION 'Runtime role % can execute %', runtime_role, fn;
		END IF;
	END LOOP;

	IF has_table_privilege(runtime_role, 'public.rag_source_revisions', 'DELETE, TRUNCATE, TRIGGER')
		OR has_any_column_privilege(runtime_role, 'public.rag_source_revisions', 'INSERT, UPDATE') THEN
		RAISE EXCEPTION 'Runtime role % can modify the revision registry', runtime_role;
	END IF;

	IF has_table_privilege(runtime_role, 'public.integration_outbox', 'DELETE, TRUNCATE, TRIGGER')
		OR has_any_column_privilege(runtime_role, 'public.integration_outbox', 'REFERENCES')
		OR EXISTS (
			SELECT 1 FROM pg_class
			WHERE oid IN ('public.integration_outbox'::regclass, 'public.rag_source_revisions'::regclass)
				AND pg_has_role(runtime_role, relowner, 'MEMBER')
		) THEN
		RAISE EXCEPTION 'Runtime role % has excessive outbox or registry access', runtime_role;
	END IF;
	IF runtime_kind = 'admin' THEN
		IF NOT (has_table_privilege(runtime_role, 'public.integration_outbox', 'SELECT')
			AND has_table_privilege(runtime_role, 'public.integration_outbox', 'INSERT')
			AND has_table_privilege(runtime_role, 'public.integration_outbox', 'UPDATE')) THEN
			RAISE EXCEPTION 'Admin role % needs SELECT, INSERT and UPDATE on the outbox', runtime_role;
		END IF;
	ELSIF has_any_column_privilege(runtime_role, 'public.integration_outbox', 'SELECT, INSERT, UPDATE') THEN
		RAISE EXCEPTION 'Unexpected outbox access for runtime role %', runtime_role;
	END IF;

	IF EXISTS (
		SELECT 1 FROM pg_catalog.pg_class
		WHERE oid IN ('public.projects'::regclass, 'public.knowledge_docs'::regclass,
		              'public."BlogLink"'::regclass)
			AND (pg_has_role(runtime_role, relowner, 'MEMBER')
				OR has_table_privilege(runtime_role, oid, 'TRIGGER'))
	) THEN
		RAISE EXCEPTION 'Runtime role % owns or can install triggers on a source table', runtime_role;
	END IF;

	IF EXISTS (
		SELECT 1
		FROM (VALUES ('public.projects'::regclass), ('public.knowledge_docs'::regclass),
		             ('public."BlogLink"'::regclass)) AS source(rel)
		CROSS JOIN (VALUES ('public.advance_rag_source_updated_at()'::regprocedure, 31),
		                   ('public.enqueue_rag_content_change()'::regprocedure, 21)) AS expected(fn, trigger_type)
		WHERE NOT EXISTS (
			SELECT 1 FROM pg_catalog.pg_trigger
			WHERE tgrelid = source.rel AND tgfoid = expected.fn AND NOT tgisinternal AND tgnargs = 0
				-- BEFORE insert/update/delete records tombstones. AFTER insert/update emits stored rows.
				AND tgtype = expected.trigger_type AND tgenabled IN ('O', 'A')
				AND tgqual IS NULL AND cardinality(tgattr) = 0
		) OR (SELECT count(*) FROM pg_catalog.pg_trigger
			WHERE tgrelid = source.rel AND NOT tgisinternal) <> 2
	) THEN
		RAISE EXCEPTION 'A source revision or outbox trigger is missing, disabled or misconfigured';
	END IF;
END;
$$;
