#!/usr/bin/env bash
# An isolated PostgreSQL cluster. No credentials or URLs from a deployed environment.
set -euo pipefail
cd "$(dirname "$0")/.."
unset PGHOST PGUSER PGDATABASE PGSERVICE PGSERVICEFILE PGOPTIONS PGHOSTADDR PGPASSWORD PGPASSFILE
work="$(mktemp -d /tmp/admin-role-test.XXXXXXXX)"
trap 'if [ -f "$work/data/postmaster.pid" ]; then pg_ctl -D "$work/data" -m fast -w stop; fi; rm -rf -- "$work"' EXIT
export PGPORT
export LC_ALL=C
export PGHOST="$work" PGUSER=fixture_dba PGDATABASE=postgres
initdb -U "$PGUSER" --auth-local=trust --auth-host=scram-sha-256 -D "$work/data" >/dev/null
for attempt in 1 2 3; do
  PGPORT="$(bun -e 'const s = Bun.listen({hostname:"127.0.0.1", port:0, socket:{data(){}}}); console.log(s.port);s.stop()')"
  log="$work/postgres-$attempt.log"
  if pg_ctl -D "$work/data" -o "-k $work -h 127.0.0.1 -p $PGPORT" -l "$log" -w start; then break; fi
  if [ "$attempt" = 3 ] || ! grep -Fq 'Address already in use' "$log"; then
    cat "$log" >&2
    exit 1
  fi
done
export MIGRATION_ROLE=fixture_owner ADMIN_APP_ROLE=fixture_admin RAG_APP_ROLE=fixture_rag
owner_key="$(openssl rand -hex 24)"
admin_key="$(openssl rand -hex 24)"
rag_key="$(openssl rand -hex 24)"
psql -X -q -v ON_ERROR_STOP=1 <<SQL
CREATE ROLE fixture_owner LOGIN PASSWORD '$owner_key';
CREATE ROLE fixture_admin LOGIN PASSWORD '$admin_key';
CREATE ROLE fixture_rag LOGIN PASSWORD '$rag_key';
CREATE DATABASE role_test OWNER fixture_owner;
SQL
export PGDATABASE=role_test
psql -X -q -v ON_ERROR_STOP=1 <<'SQL'
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CREATE ON SCHEMA public TO fixture_owner;
CREATE EXTENSION vector;
SQL
unset PGHOST PGUSER PGDATABASE
export DATABASE_URL="postgres://fixture_owner:$owner_key@127.0.0.1:$PGPORT/role_test"
owner_sql() { psql -X -q -v ON_ERROR_STOP=1 -h "$work" -U fixture_owner -d role_test "$@"; }
dba_sql() { psql -X -q -v ON_ERROR_STOP=1 -h "$work" -U fixture_dba -d role_test "$@"; }
must_fail() {
  local expected="$1"
  shift
  if "$@" >"$work/error" 2>&1 || ! grep -Fq "$expected" "$work/error"; then
    echo "Expected failure containing $expected" >&2
    cat "$work/error" >&2
    exit 1
  fi
}
must_fail 'Invalid verification mode' bun run db:preflight --isolated-cutove
must_fail 'Invalid verification mode' bun run db:verify-restore --isolated-cutover
must_fail 'Provide distinct' env ADMIN_APP_ROLE='' RAG_APP_ROLE='' bun run db:verify
must_fail 'Provide distinct' env RAG_APP_ROLE=fixture_admin bun run db:preflight
must_fail 'dedicated migration login' env MIGRATION_ROLE='' bun run db:preflight
must_fail 'dedicated migration login' env ADMIN_APP_ROLE=fixture_owner bun run db:preflight
must_fail 'Missing or overprivileged' env RAG_APP_ROLE=missing_role bun run db:preflight
dba_sql -c 'GRANT fixture_admin TO fixture_rag'
must_fail 'Missing or overprivileged' bun run db:preflight
dba_sql -c 'REVOKE fixture_admin FROM fixture_rag'
# Default NULL datacl includes PUBLIC CONNECT. Revocation must also block real logins.
must_fail 'PUBLIC CONNECT' bun run db:preflight
must_fail 'PUBLIC CONNECT' bun run db:preflight --isolated-cutover
owner_sql -c 'REVOKE CONNECT ON DATABASE role_test FROM PUBLIC'
must_fail 'permission denied for database' env PGPASSWORD="$admin_key" psql -X -h 127.0.0.1 -U fixture_admin -d role_test -c 'SELECT 1'
must_fail 'permission denied for database' env PGPASSWORD="$rag_key" psql -X -h 127.0.0.1 -U fixture_rag -d role_test -c 'SELECT 1'
dba_sql -c 'CREATE ROLE fixture_old LOGIN; CREATE ROLE fixture_group; GRANT fixture_group TO fixture_old; GRANT CONNECT ON DATABASE role_test TO fixture_group'
must_fail 'Cutover requires' bun run db:preflight --isolated-cutover
must_fail 'Cutover requires' bun run db:preflight
dba_sql -c 'REVOKE CONNECT ON DATABASE role_test FROM fixture_group'
# Hold another session open for the duration of the check, without a timed sleep.
owner_sql -c '\! bun run db:preflight --isolated-cutover' >"$work/session" 2>&1
grep -Fq 'Cutover requires' "$work/session"
bun run db:preflight --isolated-cutover
bun run db:migrate
must_fail 'needs SELECT, INSERT and UPDATE' bun run db:verify --isolated-cutover
bun run db:role-plan >"$work/grants.sql"
owner_sql --single-transaction -f "$work/grants.sql"
bun run db:verify --isolated-cutover
owner_sql -c 'GRANT CONNECT ON DATABASE role_test TO PUBLIC'
must_fail 'PUBLIC CONNECT' bun run db:verify
must_fail 'PUBLIC CONNECT' bun run db:verify --isolated-cutover
must_fail 'Restore target' bun run db:verify-restore
owner_sql -c 'REVOKE CONNECT ON DATABASE role_test FROM PUBLIC'
must_fail 'need CONNECT' bun run db:verify
bun run db:verify-restore
owner_sql -c 'GRANT CONNECT ON DATABASE role_test TO fixture_admin'
dba_sql -c 'GRANT fixture_admin TO fixture_old'
must_fail 'Missing or overprivileged' bun run db:verify
dba_sql -c 'REVOKE fixture_admin FROM fixture_old'
must_fail 'need CONNECT' bun run db:verify
must_fail 'Cutover requires' bun run db:preflight --isolated-cutover
owner_sql -c 'GRANT CONNECT ON DATABASE role_test TO fixture_rag WITH GRANT OPTION'
must_fail 'CONNECT WITH GRANT OPTION' bun run db:verify
must_fail 'CONNECT WITH GRANT OPTION' bun run db:preflight
owner_sql -c 'REVOKE GRANT OPTION FOR CONNECT ON DATABASE role_test FROM fixture_rag'
owner_sql -c 'GRANT CONNECT ON DATABASE role_test TO PUBLIC'
must_fail 'PUBLIC CONNECT' bun run db:verify
owner_sql -c 'REVOKE CONNECT ON DATABASE role_test FROM PUBLIC'
bun run db:preflight
must_fail 'Restore target' bun run db:verify-restore
must_fail 'restore database owner' psql -X -q -v ON_ERROR_STOP=1 -h "$work" -U fixture_admin -d role_test -f scripts/verify-rag-restore-isolation.sql
bun run db:verify

# Use actual TCP logins. A legacy Admin writes only source rows. Current Admin
# can also claim outbox work, and the RAG login can update its own tables.
PGPASSWORD="$admin_key" psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U fixture_admin -d role_test <<'SQL'
INSERT INTO public.projects (id,title,slug,summary,description,category,"updatedAt")
VALUES ('legacy','Old runtime','before','s','d','test',now());
UPDATE public.projects SET slug = 'after' WHERE id = 'legacy';
DELETE FROM public.projects WHERE id = 'legacy';
DO $$ BEGIN
  IF (SELECT count(*) FROM public.integration_outbox WHERE event_type='rag') <> 4 THEN
    RAISE EXCEPTION 'Legacy Admin did not enqueue four events';
  END IF;
END $$;
UPDATE public.integration_outbox SET status='processing' WHERE status='pending';
SQL
PGPASSWORD="$rag_key" psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U fixture_rag -d role_test <<'SQL'
INSERT INTO rag.documents (source_type,source_ref,title) VALUES ('project','after','test');
INSERT INTO rag.chunks (id,document_id,chunk_index,source_type,source_ref,content,contextual_content,token_count,checksum,embedding)
SELECT gen_random_uuid(),id,0,'project','after','content','context',1,repeat('a',64),array_fill(0.1::real,ARRAY[1536])::vector
FROM rag.documents WHERE source_ref='after';
DELETE FROM rag.chunks WHERE source_ref='after';
UPDATE rag.documents SET status='deleted' WHERE source_ref='after';
INSERT INTO rag.ingestion_runs (trigger_type) VALUES ('project');
UPDATE rag.ingestion_runs SET status='completed' WHERE trigger_type='project';
INSERT INTO rag.staged_actions (session_id,tool,payload,description,expires_at)
VALUES ('test','test','{}','test',now());
DELETE FROM rag.staged_actions WHERE session_id='test';
SQL
for role in fixture_admin fixture_rag; do
  key="$admin_key"
  if [ "$role" = fixture_rag ]; then key="$rag_key"; fi
  must_fail 'permission denied' env PGPASSWORD="$key" psql -X -h 127.0.0.1 -U "$role" -d role_test -c 'CREATE TABLE public.unexpected(id int)'
  must_fail 'permission denied' env PGPASSWORD="$key" psql -X -h 127.0.0.1 -U "$role" -d role_test -c "SELECT public.advance_rag_source_revision('project','after',now())"
done
must_fail 'permission denied' env PGPASSWORD="$rag_key" psql -X -h 127.0.0.1 -U fixture_rag -d role_test -c 'SELECT payload FROM public.integration_outbox'
must_fail 'permission denied' env PGPASSWORD="$admin_key" psql -X -h 127.0.0.1 -U fixture_admin -d role_test -c 'SELECT * FROM rag.documents'
owner_sql -c 'GRANT SELECT (email) ON public.contact_forms TO fixture_rag'
must_fail 'Unexpected access' bun run db:verify
owner_sql -c 'REVOKE SELECT (email) ON public.contact_forms FROM fixture_rag'
owner_sql -c 'GRANT DELETE ON rag.documents TO fixture_rag'
must_fail 'Unexpected access' bun run db:verify
owner_sql -c 'REVOKE DELETE ON rag.documents FROM fixture_rag'
owner_sql -c 'REVOKE INSERT ON rag.chunks FROM fixture_rag'
must_fail 'Missing access' bun run db:verify
owner_sql -c 'GRANT INSERT ON rag.chunks TO fixture_rag'
owner_sql -c 'GRANT CREATE ON SCHEMA public TO fixture_rag'
must_fail 'Missing or overprivileged' bun run db:preflight
owner_sql -c 'REVOKE CREATE ON SCHEMA public FROM fixture_rag'
owner_sql -c 'ALTER TABLE public.rag_source_revisions DROP CONSTRAINT rag_source_revisions_finite'
must_fail 'Missing or invalid finite' bun run db:verify
owner_sql -c 'ALTER TABLE public.rag_source_revisions ADD CONSTRAINT rag_source_revisions_finite CHECK (true)'
must_fail 'Missing or invalid finite' bun run db:preflight
owner_sql -c 'ALTER TABLE public.rag_source_revisions DROP CONSTRAINT rag_source_revisions_finite, ADD CONSTRAINT rag_source_revisions_finite CHECK (isfinite(source_revision)) NOT VALID'
must_fail 'Missing or invalid finite' bun run db:verify
owner_sql -c 'ALTER TABLE public.rag_source_revisions VALIDATE CONSTRAINT rag_source_revisions_finite'
bun run db:verify
dba_sql -c 'GRANT USAGE ON SCHEMA public TO fixture_admin WITH GRANT OPTION'
must_fail 'Missing or overprivileged' bun run db:verify
dba_sql -c 'REVOKE GRANT OPTION FOR USAGE ON SCHEMA public FROM fixture_admin'
dba_sql -c 'GRANT USAGE ON SCHEMA rag TO fixture_rag WITH GRANT OPTION'
must_fail 'Missing or overprivileged' bun run db:verify
dba_sql -c 'REVOKE GRANT OPTION FOR USAGE ON SCHEMA rag FROM fixture_rag'
dba_sql -c 'ALTER TYPE public."BookingStatus" OWNER TO fixture_admin'
must_fail 'Missing or overprivileged' bun run db:preflight
dba_sql -c 'ALTER TYPE public."BookingStatus" OWNER TO fixture_owner'
dba_sql -c 'ALTER TABLE public.projects OWNER TO fixture_dba'
must_fail 'unexpected owner' bun run db:preflight
dba_sql -c 'ALTER TABLE public.projects OWNER TO fixture_owner'
must_fail 'requires a 0018 database' env LEGACY_ROLE=fixture_dba bun run db:ownership-plan
dba_sql -c 'CREATE TABLE public.owned(id int); ALTER TABLE public.owned OWNER TO fixture_rag; REVOKE ALL ON public.owned FROM fixture_rag'
must_fail 'Missing or overprivileged' bun run db:preflight
dba_sql -c 'DROP TABLE public.owned'
bun run db:verify

# A phased restore omits ACLs. Verify the isolated target before granting CONNECT.
pg_dump -Fc -h "$work" -U fixture_owner -d role_test -f "$work/snapshot"
dba_sql -c 'CREATE DATABASE restore_test OWNER fixture_owner'
dba_sql -c 'REVOKE CONNECT ON DATABASE restore_test FROM PUBLIC'
psql -X -q -v ON_ERROR_STOP=1 -h "$work" -U fixture_dba -d restore_test \
  -c 'REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT CREATE ON SCHEMA public TO fixture_owner; CREATE EXTENSION vector'
(
  export DATABASE_URL="postgres://fixture_owner:$owner_key@127.0.0.1:$PGPORT/restore_test"
  restore_sql() { psql -X -q -v ON_ERROR_STOP=1 -h "$work" -U fixture_owner -d restore_test "$@"; }
  restore_sql -f scripts/verify-rag-restore-isolation.sql
  for phase in pre-data data post-data; do
    pg_restore -h "$work" -U fixture_owner -d restore_test --section="$phase" \
      --exit-on-error --no-owner --no-comments --no-acl "$work/snapshot"
  done
  bun run db:preflight
  must_fail 'Non-owner EXECUTE' bun run db:verify-restore
  restore_sql --single-transaction -f drizzle/0026_restrict_rag_revision_access.sql -f "$work/grants.sql"
  bun run db:verify-restore
  [ "$(restore_sql -Atc 'SELECT count(*) FROM public.integration_outbox')" = 4 ]
  restore_sql -c 'GRANT CONNECT ON DATABASE restore_test TO fixture_admin, fixture_rag'
  bun run db:verify
  for role in fixture_admin fixture_rag; do
    psql -X -q -v ON_ERROR_STOP=1 -h "$work" -U "$role" -d restore_test \
      -c "SET portfolio.runtime = '${role#fixture_}'" -f scripts/verify-rag-restore.sql
  done
)
# Simulate the exact digest from the last draft in this throwaway cluster only.
owner_sql -c "UPDATE drizzle.__drizzle_migrations SET hash='f1746ab983abbf1674b11d6a8541d20e2009cde800fb3c0ef767cf53577e13c3' WHERE created_at=1797146586121"
must_fail 'unknown 0025 hash' bun run db:preflight
must_fail 'unknown 0025 hash' bun run db:verify
echo 'Isolation, direct CONNECT, runtime separation, legacy writes, phased restore and 0025 draft checks passed.'
