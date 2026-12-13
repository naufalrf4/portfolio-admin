-- Owner check for every upgrade, including a journaled restore. Explicit grants
-- survive REVOKE FROM PUBLIC, and column grants live separately from table ACLs.
DO $$
DECLARE
	admin_role oid := (SELECT oid FROM pg_roles WHERE rolname::text = nullif(current_setting('portfolio.admin_role', true), ''));
	fn regprocedure;
	bad_grant record;
BEGIN
	FOREACH fn IN ARRAY ARRAY[
		'public.advance_rag_source_revision(text,text,timestamptz)'::regprocedure,
		'public.advance_rag_source_updated_at()'::regprocedure,
		'public.enqueue_rag_content_change()'::regprocedure
	] LOOP
		IF EXISTS (
			SELECT 1 FROM pg_proc AS p
			CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) AS acl
			WHERE p.oid = fn AND acl.grantee <> p.proowner
		) THEN
			RAISE EXCEPTION 'Non-owner EXECUTE grant on %', fn;
		END IF;
	END LOOP;

	SELECT c.oid::regclass AS relation, acl.privilege_type INTO bad_grant
	FROM pg_class AS c
	CROSS JOIN LATERAL (
		SELECT c.relacl AS permissions
		UNION ALL
		SELECT a.attacl FROM pg_attribute AS a WHERE a.attrelid = c.oid AND a.attacl IS NOT NULL
	) AS grants
	CROSS JOIN LATERAL aclexplode(grants.permissions) AS acl
	WHERE c.oid IN ('public.projects'::regclass, 'public.knowledge_docs'::regclass,
		'public."BlogLink"'::regclass, 'public.rag_source_revisions'::regclass, 'public.integration_outbox'::regclass)
		AND acl.grantee <> c.relowner
		AND (
			acl.privilege_type = 'TRIGGER'
			OR (c.oid = 'public.rag_source_revisions'::regclass AND acl.privilege_type <> 'SELECT')
			OR (c.oid = 'public.integration_outbox'::regclass AND (
				acl.grantee IS DISTINCT FROM admin_role OR acl.is_grantable
				OR acl.privilege_type NOT IN ('SELECT', 'INSERT', 'UPDATE')
			))
		)
	LIMIT 1;
	IF FOUND THEN
		RAISE EXCEPTION 'Unexpected non-owner % grant on %. Check ACLs and ADMIN_APP_ROLE.',
			bad_grant.privilege_type, bad_grant.relation;
	END IF;
END;
$$;
