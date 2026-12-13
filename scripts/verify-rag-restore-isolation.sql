-- Run before pg_restore and keep the target private through ACL replay.
-- No changes here: an operator must provision the isolated target explicitly.
DO $$
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_database AS db
		CROSS JOIN LATERAL aclexplode(coalesce(db.datacl, acldefault('d', db.datdba))) AS acl
		WHERE db.datname = current_database() AND acl.grantee = 0 AND acl.privilege_type = 'CONNECT'
	) OR EXISTS (
		SELECT 1 FROM pg_roles
		WHERE rolcanlogin AND NOT rolsuper AND rolname <> current_user
			AND has_database_privilege(oid, current_database(), 'CONNECT')
	) OR EXISTS (
		SELECT 1 FROM pg_stat_activity
		WHERE datname = current_database() AND pid <> pg_backend_pid() AND usename IS NOT NULL
	) THEN
		RAISE EXCEPTION 'Restore target must have no other clients and only its owner may connect as a non-superuser';
	END IF;
END;
$$;
