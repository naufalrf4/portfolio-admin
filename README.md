# Admin

Standalone Next.js content/API authority and owner of database migrations. Build with `bun install --frozen-lockfile && bun run build`; migrate with `bun run db:migrate`. Runtime dependencies: PostgreSQL and private RAG API (`RAG_SERVICE_URL`).

GitHub Actions publishes immutable GHCR images from `main`. Configure the repository variables `ADMIN_R2_ACCOUNT_ID` and `ADMIN_R2_BUCKET_NAME` before publishing: Next Image validates the private R2 hostname during the build. `ADMIN_NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN`, `ADMIN_NEXT_PUBLIC_GA_MEASUREMENT_ID`, and `ADMIN_NEXT_PUBLIC_VAPID_PUBLIC_KEY` are optional public build inputs for those client features.

## Integration outbox rollout

Migrations `0019` through `0028` add the durable email, Calendar and RAG outbox, ingestion leases, idempotency and the per-source revision registry. The registry preserves tombstones independently of outbox retention. Keep its rows. A tombstone lost from both the outbox and RAG documents before backfill cannot be recovered from those tables.

Migration `0025` reconciles current rows, RAG documents and retained outbox revisions with an explicit time zone. Invalid, zone-less or non-finite revisions stay in the outbox for review. Migration `0026` restricts the registry and helper functions. Migration `0027` captures each delete or rename tombstone when allocated, then publishes successful inserts and updates from the stored row in UTC. Skipped conflicts may leave gaps in revision numbers.

Migration `0028` locks a conflicting source row before advancing its registry entry. It rejects new infinite source timestamps, allows legacy invalid rows to be corrected or deleted with a finite revision, validates registry values and indexes processing leases. Before `0028`, preflight stops on an existing non-finite registry entry. After migration, verification checks the validated finite constraint in the catalog. Compare source snapshots, retained events and RAG documents before a reviewed repair. Do not reset a watermark or remove outbox history. The constraint validation takes an exclusive registry lock and index creation pauses outbox writes. Drain writers for the entire migration batch. A bulk writer encountering SQLSTATE `40P01` or `40001` must retry the whole transaction from a fresh read.

Use `bun run db:migrate` for every database, including local development. Schema diff tools such as `drizzle-kit push` omit trigger bodies. The `db:push` shortcut has been removed. Seed writes always enqueue source events. The old `--skip-ingest` flag exits before writes. `bun run db:seed --skip-full-ingest` skips only the additional full export, leaving per-source events eligible for dispatch. Use an isolated local database with no dispatcher or provider credentials when rehearsing seed changes.

Verify the schema and permissions with the new migrator first. Start Admin and the **updated RAG** service with dispatch stopped. The same cron route handles Telegram, Web Push, email, Calendar and RAG. Agree on a pause for all five, stop existing callers and check both outboxes when resuming. Confirm service health and the RAG ingest contract before enabling dispatch. Before ownership or schema changes, abort by retaining the previous deployment. After migration, stop dispatch, rerun the new verifier and switch only the Admin runtime. Keep its restricted login, the new schema, migrator, verifier and RAG. An older Admin can still write source rows through owner-run triggers. Queued events wait for the new dispatcher. Keep booking mutations and manual or bulk ingestion paused during rollback. Older Admin images can write Calendar synchronously and omit required source revisions in bulk exports. The old verifier rejects a newer schema.

### Revision registry migration window

Run `bun run db:migrate` with the new Admin migrator image. It runs Drizzle Kit directly with a migration config that sets the postgres.js startup parameter `lock_timeout=5s`, overriding conflicting URL and `options` values. Bare `drizzle-kit migrate` skips that config. Use a direct PostgreSQL connection that accepts startup parameters. The timeout covers each lock acquisition from the journal onward. Total migration time can exceed five seconds.

Schedule a quiet window for source, outbox and RAG writes. From `0024`, the migrator takes `SHARE ROW EXCLUSIVE` on the source tables up front, then `SHARE` on the outbox and RAG documents for backfill. It uses [CREATE OR REPLACE TRIGGER](https://www.postgresql.org/docs/14/sql-createtrigger.html) without upgrading the source lock. Earlier pending migrations can still block readers until the whole batch commits. Verify PostgreSQL 14 or later, pgvector and the migration role on a restored copy. The owner needs database CREATE for the Drizzle schema, DDL rights on the affected objects and permission to create functions in `public`. The parser in `0025` needs no TEMP grant. Conversion errors in SQLSTATE class 22 leave the event available for inspection. Other errors abort migration.

Before the migration window, check for old transactions holding locks on the affected tables:

```sql
SELECT activity.pid, activity.application_name, activity.state,
       activity.xact_start, clock_timestamp() - activity.xact_start AS xact_age,
       locks.relation::regclass AS relation, locks.mode,
       activity.wait_event_type, activity.wait_event, left(activity.query, 180) AS query
FROM pg_locks AS locks
JOIN pg_stat_activity AS activity USING (pid)
WHERE activity.datname = current_database()
  AND activity.pid <> pg_backend_pid()
  AND locks.granted
  AND locks.relation IN (
    'public.projects'::regclass,
    'public.knowledge_docs'::regclass,
    'public."BlogLink"'::regclass,
    to_regclass('public.integration_outbox'),
    to_regclass('public.rag_source_revisions'),
    'rag.documents'::regclass,
    'rag.ingestion_runs'::regclass,
    to_regclass('drizzle.__drizzle_migrations')
  )
  AND activity.xact_start < clock_timestamp() - interval '30 seconds'
ORDER BY activity.xact_start;
```

Let old transactions finish and repeat the [preflight](#permission-gate-for-upgrades-and-restores) before running `bun run db:migrate`. On timeout or SIGTERM, hold the rollout, confirm the migrator session has ended and rerun preflight before retrying.

On every target including staging, `SELECT created_at, hash FROM drizzle.__drizzle_migrations WHERE created_at = 1797146586121` shows the recorded digest if the journal exists. `db:preflight` and `db:verify` compare it with SHA-256 of the packaged `0025` file. Earlier drafts include hashes starting with `7127eb83`, `5888de72`, `5b662059` and `f1746ab9`. A mismatch or a registry without the corresponding journal entry blocks rollout. Drizzle skips recorded migrations. Replacing triggers in `0027` cannot undo a bad backfill. Preserve the copy, compare affected watermarks with source history, retained events and RAG documents, then request a reviewed forward repair. Never rewrite the journal or lower revisions automatically.

To test backfill on a disposable loopback copy at `0024` whose name contains `test`, run `psql -X "$TEST_DATABASE_URL" -f scripts/test-migration-0025.sql`. The probe runs the actual migration against valid and invalid timestamps and rolls back its changes.

### Permission gate for upgrades and restores

Use three direct PostgreSQL logins without elevated attributes or role memberships in either direction. Require owner approval for provisioning, changes to ownership or grants, credentials and cutover. Rehearse against an isolated restore first. Keep the previous shared login and all service clients disconnected during cutover.

| Login | Use | Required access |
| --- | --- | --- |
| `MIGRATION_ROLE` | Admin preflight, migration, verification and one-shot RAG bootstrap | CREATE on the database and public schema. Own the managed objects including the Drizzle journal, RAG tables and trigger functions. Have the DBA install pgvector in public. |
| `ADMIN_APP_ROLE` | Current or previous Admin runtime | App table grants including SELECT, INSERT and UPDATE on the integration outbox. No registry, RAG or journal access. |
| `RAG_APP_ROLE` | RAG runtime | USAGE on public for pgvector and on rag for its four tables. No Admin table or journal access. |

Inventory existing owners and [effective privileges](https://www.postgresql.org/docs/current/functions-info.html#FUNCTIONS-INFO-ACCESS-TABLE) before changing any grants. Scope ownership transfers to reviewed application objects. Avoid blanket ownership transfers, broad default privileges and grant options. Review any PUBLIC CREATE grant on older databases. Neither runtime may own managed objects or create objects in the application schemas. Keep the database and secret store unchanged until the owner authorizes the plan.

#### Handoff from one shared owner at 0018

First confirm the actual journal and ownership on a restored copy. An image tag cannot establish the database state. Have the DBA provision three distinct LOGIN roles with independent credentials and no memberships, SUPERUSER, CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS. Give the migration role CONNECT and CREATE on this database and USAGE and CREATE on public. Restrict access to the maintenance network. Keep runtime logins disconnected. Changing the database owner or disabling a provider-managed account requires a separate decision.

Use the candidate migrator with an approved inventory connection that can read the journal. Set `LEGACY_ROLE` to the inventoried object owner. Both plans only print SQL. Never pipe the output directly to a database.

```sh
set -eu
: "${MIGRATION_ROLE:?migration login required}" "${ADMIN_APP_ROLE:?Admin login required}" "${RAG_APP_ROLE:?RAG login required}"
export MIGRATION_ROLE ADMIN_APP_ROLE RAG_APP_ROLE
umask 077
LEGACY_ROLE="${LEGACY_ROLE:?existing owner required}" DATABASE_URL="${INVENTORY_DB:?inventory connection required}" bun run db:ownership-plan > ownership.sql
bun run db:role-plan > reviewed-grants.sql
```

The read-only inventory requires exactly the journal prefix through `0018` and a single owner of the 36 managed objects plus the journal sequence. It proposes [schema](https://www.postgresql.org/docs/17/sql-alterschema.html), [type](https://www.postgresql.org/docs/17/sql-altertype.html) and [table](https://www.postgresql.org/docs/17/sql-altertable.html) ownership changes. The serial sequence follows the journal table. Database ownership, the public schema, pgvector, dormant Prisma objects and unrelated tables stay unchanged. Stop on mixed ownership or a different baseline and review a target-specific plan. Skip ownership transfer on a fresh database or a restore already owned by the migrator.

[PostgreSQL grants CONNECT to PUBLIC by default](https://www.postgresql.org/docs/17/ddl-priv.html). Revoking a direct grant alone leaves that path open. Review backup, monitoring, legacy and provider access with the DBA before restricting the database. Keep a separate recovery path. ACLs cannot block superusers or end existing sessions. Isolate the network, stop all callers and drain old connections. If these conditions cannot be met, stop and review a separate database or maintenance plan with the owner.

The following is a **DBA proposal** for the approved target. Run in psql with the three role names exported. Review separate revocations for other logins and groups, including the legacy role. Never disable a shared provider role across the cluster.

```sql
\set ON_ERROR_STOP on
\getenv migration MIGRATION_ROLE
\getenv admin ADMIN_APP_ROLE
\getenv rag RAG_APP_ROLE
SELECT current_database() AS db \gset
BEGIN;
GRANT CONNECT ON DATABASE :"db" TO :"migration";
REVOKE CONNECT ON DATABASE :"db" FROM PUBLIC, :"admin", :"rag";
COMMIT;
```

1. After approval, recheck the inventory, restrict CONNECT and prevent old credentials from reconnecting. Have the DBA apply `ownership.sql` in one transaction with `psql -X -v ON_ERROR_STOP=1 --single-transaction -f ownership.sql` against the approved target. Close the DBA and inventory sessions.
2. Use the migration login for `TARGET_DB`. Run `DATABASE_URL="$TARGET_DB" bun run db:preflight --isolated-cutover` **before** RAG bootstrap and `db:migrate`. Only the migrator may connect as a non-superuser, and no other client session may remain. The same isolation check runs automatically on preflight while migrations through `0028` are pending. From `0018` onward, preflight and verification check ownership at that journal version. Bootstrap and migration alone skip those checks.
3. After migration, apply the reviewed object grants as the migration owner in a separate transaction. Close that session and run `DATABASE_URL="$TARGET_DB" bun run db:verify --isolated-cutover` before opening runtime access. For a restore, use the stricter owner and ACL replay procedure below.
4. With the network still restricted, the DBA can grant both logins direct access using `GRANT CONNECT ON DATABASE :"db" TO :"admin", :"rag";` with the same psql variables. Omit grant options. Keep PUBLIC revoked. Run `DATABASE_URL="$TARGET_DB" bun run db:verify` **without flags** and the two login probes below before startup. Require 29/29 and verified runtime privileges. Stop on any error. Routine preflight permits existing runtime access but rejects PUBLIC CONNECT and grantable runtime CONNECT. Normal verification also requires both direct grants.

`bun run db:test-roles` starts and removes a private loopback PostgreSQL cluster. It needs local PostgreSQL binaries, pgvector, Bun and OpenSSL. It tests real password logins, default and explicit PUBLIC access, stale sessions, inherited and grantable access, legacy source writes, pgvector DML, a draft digest and phased restore with ACL replay.

### Booking delivery and event recovery

Status edits lock one booking and use a new UUID for each transition. A repeated status has no side effects. An unconfigured Calendar leaves confirmation email on the direct outbox path. For a connected Calendar, the status response returns `calendarPending` until the worker stores the links and queues confirmation email in one transaction. Refresh the booking to see the links. The worker holds only that booking row across the bounded Calendar request. A retry uses the same Google event ID and verifies the booking reference after a conflict. Cancellation invalidates a pending confirmation and queues the matching event cancellation. The worker also checks the current status and skips a superseded confirmation. An authorization failure remains visible in the outbox for reconnection and retry. When the original Calendar ID is missing or changed, the worker refuses to send a cancellation to the current calendar. For legacy bookings, locate the original invitation and reconcile it with the calendar owner before any retry. Never assume the currently configured calendar owns the event.

One dispatch call admits at most 20 jobs and stops taking new work after 10 seconds. Its final RAG call can take another 45 seconds. Allow time for the notification worker and database work as well. Investigate lease expiry and unexpected delivery counts before retrying. Check both runtime health probes, the authenticated RAG ingest contract and provider availability first.

```sql
SELECT id, event_type, attempts, created_at FROM public.integration_outbox
WHERE status = 'dead' ORDER BY created_at;
```

From the matching Admin checkout or migrator image, use an approved direct database URL with the Admin runtime grants. Run `bun run db:retry-event rag EVENT_ID` for a failed project or blog instead of saving unchanged content. The same command accepts `booking-calendar` after checking the target calendar and existing invitation. For email, verify the provider delivery record first. Only after accepting duplicate-send risk run `bun run db:retry-event email EVENT_ID --allow-duplicate-email`. These commands reset attempts on one matching dead event and retain its key and payload. They reject pending, sent and mismatched rows. They do not start dispatch.

### Analytics overview

The existing numeric `uniqueVisitors` field remains compatible. Check `visitorMetric` before comparing periods. GA4 reports `totalUsers`. Local fallback reports `sessions` and exposes the same count under `uniqueSessions` because the local table has session identifiers only.

### Contact reply retries

Both contact reply forms send the existing `Idempotency-Key` header. While the page stays mounted, retrying the same unconfirmed subject and message for a contact reuses its key. Editing the submitted draft or sending again after acknowledgement creates a new key. A reload or another tab starts a new attempt. Reusing a key for a different rendered email returns HTTP 409 and leaves the current contact unchanged. Check the outbox before resending after a lost response across sessions. SMTP delivery can still repeat if the provider accepts mail but loses the acknowledgement.

### Retention decision gap

Outbox payloads include contact and booking email bodies, so they contain personal data. No automatic retention or deletion is enabled; pending, failed, dead, and sent rows are all retained. The owner must decide the retention period and whether sent payloads should be deleted or redacted before any cleanup job is implemented. A possible policy is to remove sent rows after 30 days while preserving pending and dead rows for delivery or operator action, but that remains a proposal and requires explicit approval.

### Backup and restore gate

Production rollout remains blocked until an approved backup is restored and verified in isolation. Use a fresh, private database owned by the migration login, export the three role names above and set `TARGET_DB` to the owner's direct URL. Preinstall pgvector in public. Before any import, revoke CONNECT on the target database from PUBLIC and all non-owner logins, and confirm there are no other clients. Keep network access restricted throughout, including for superusers. The isolation check rejects a non-owner session or any other non-superuser login with CONNECT. If a runtime had access during restore, discard the isolated copy and repeat from the trusted backup. Revocation alone cannot repair a modified registry.

The commands omit ownership, comments and ACLs so a restore can succeed without source roles. **`--no-acl` removes archived revocations.** Replay the idempotent `0026` revocations even when already journaled. Drizzle skips journaled migrations.

```sh
set -eu
psql -X -v ON_ERROR_STOP=1 "$TARGET_DB" -f scripts/verify-rag-restore-isolation.sql
pg_restore --dbname="$TARGET_DB" --section=pre-data --exit-on-error --no-owner --no-comments --no-acl "$ARCHIVE"
pg_restore --dbname="$TARGET_DB" --section=data --exit-on-error --no-owner --no-comments --no-acl "$ARCHIVE"
pg_restore --dbname="$TARGET_DB" --section=post-data --exit-on-error --no-owner --no-comments --no-acl "$ARCHIVE"
DATABASE_URL="$TARGET_DB" bun run db:preflight
DATABASE_URL="$TARGET_DB" bun run db:migrate
psql -X --single-transaction -v ON_ERROR_STOP=1 "$TARGET_DB" -f drizzle/0026_restrict_rag_revision_access.sql
psql -X -v ON_ERROR_STOP=1 "$TARGET_DB" -f scripts/verify-rag-restore-isolation.sql
```

With CONNECT still restricted, apply the approved object grants and run `DATABASE_URL="$TARGET_DB" bun run db:verify-restore`. It checks isolation instead of requiring runtime CONNECT. Compare registry rows, event IDs and payloads with the backup. Only after these checks pass, grant CONNECT to the two runtime logins. Keep services stopped while checking their actual connections. Set `ADMIN_APP_DB` and `RAG_APP_DB` to the same isolated database using the respective runtime logins.

```sh
set -eu
DATABASE_URL="$TARGET_DB" bun run db:verify
psql -X -v ON_ERROR_STOP=1 "$ADMIN_APP_DB" -c "SET portfolio.runtime = 'admin'" -f scripts/verify-rag-restore.sql
psql -X -v ON_ERROR_STOP=1 "$RAG_APP_DB" -c "SET portfolio.runtime = 'rag'" -f scripts/verify-rag-restore.sql
```

Stop on any failure. Correct unexpected grants or role membership before retrying verification. Compare the outbox event count to the backup, check constraints, and record the backup timestamp and source version. A runtime rollback retains these revocations and the new migrator.

The phased restore installs triggers after data load. A data-only restore into an existing schema can enqueue synthetic events. If required, run `pg_restore --dbname="$TARGET_DB" --data-only --disable-triggers --single-transaction "$ARCHIVE"` as a superuser on an isolated target, then repeat the owner migration, permission and runtime checks above. The single transaction restores trigger state on failure. Never bypass triggers with `session_replication_role`.

Before merging changes to ingestion, booking delivery or outbox migrations, require `bun run db:test-roles` and `INTEGRATION_OUTBOX_TEST_DATABASE_URL='postgres://TEST_USER:TEST_PASSWORD@127.0.0.1:5432/portfolio_test' bun run db:test-outbox`. Use a fresh disposable loopback database with pgvector, all migrations applied, a test superuser and empty outbox, booking settings and About tables. The dispatcher tests stub all external providers and cover a lost Calendar acknowledgement, booking rollback, stale leases, explicit retry and concurrent About saves. It covers mixed-version CRUD for projects, knowledge documents and blog links, source recreation after a tombstone, slug rename, concurrency fencing and restore behavior. The route tests discard the response to A, send B and retry A with its original key. They require two outbox entries and B as the latest reply. They also check that an unchanged knowledge save keeps its indexed status and a manual request queues the locked source revision. Run it before changing this migration or trigger behavior.
