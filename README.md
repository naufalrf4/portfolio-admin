# Admin

Standalone Next.js content/API authority and owner of database migrations. Build with `bun install --frozen-lockfile && bun run build`; migrate with `bun run db:migrate`. Runtime dependencies: PostgreSQL and private RAG API (`RAG_SERVICE_URL`).

GitHub Actions publishes immutable GHCR images from `main`. Configure the repository variables `ADMIN_R2_ACCOUNT_ID` and `ADMIN_R2_BUCKET_NAME` before publishing: Next Image validates the private R2 hostname during the build. `ADMIN_NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN`, `ADMIN_NEXT_PUBLIC_GA_MEASUREMENT_ID`, and `ADMIN_NEXT_PUBLIC_VAPID_PUBLIC_KEY` are optional public build inputs for those client features.

## Integration outbox rollout

Migrations `0019_lean_skaar` through `0025_add_rag_source_revision_registry` add the durable email/RAG outbox, source-write triggers, the RAG revision fence, ingestion idempotency, fenced recovery of stale ingestion attempts, forward repairs for databases that already applied the original `0019` trigger, and a persistent per-source revision registry. The registry backfill reconciles current rows, RAG document revisions, and valid retained outbox revisions; invalid or non-finite manual outbox revisions are ignored by the backfill and remain available for operator review. Runtime source mutations then advance one indexed registry row per affected source, rather than scanning outbox history. Registry rows preserve tombstones independently of outbox retention and must not be deleted; no automatic cleanup is configured. The backfill cannot recover a tombstone if both its outbox event and RAG document row were already removed before migration. Admin's indexing confirmation and RAG ingest share the contracts package timestamp validator; numeric and infinite values are rejected before reaching PostgreSQL casts. Apply these migrations with the Admin migrator before starting the updated Admin and RAG runtimes. Rollback may switch the Admin runtime image to the prior version while retaining the forward-only schema; do not reverse these migrations. Old Admin runtime code can continue normal source-table writes because the trigger runs as its migration owner and persists outbox rows without granting the runtime role outbox access. Skip the prior image's `db:verify` during rollback because it rejects a newer schema; trigger-created rows wait until the updated dispatcher returns. Roll forward again with the updated Admin and RAG images. Keep the database backup/restore proof as a production rollout prerequisite.

### Revision registry migration window

Run `bun run db:migrate` with the new Admin migrator image. It runs Drizzle Kit directly with a migration config that sets the postgres.js startup parameter `lock_timeout=5s`, overriding conflicting URL and `options` values. Bare `drizzle-kit migrate` skips that config. Use a direct PostgreSQL connection that accepts startup parameters. The timeout covers each lock acquisition from the journal onward. Total migration time can exceed five seconds.

Schedule a quiet window for source, outbox and RAG writes. On an upgrade from `0024`, the registry backfill takes `SHARE` locks, then requests `ACCESS EXCLUSIVE` for source trigger replacement. When earlier migrations are pending, their stronger locks can block readers until the whole batch commits. Check the server version, pgvector and migration role on a restored copy. The role needs DDL rights on the affected objects and permission to create functions in `public`. Migration `0025` creates and drops its parser in one transaction and needs no database `TEMP` grant. Timestamp conversion errors (SQLSTATE class 22, including unknown time zones) leave the event available for inspection. Other failures abort the migration.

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
    'rag.documents'::regclass,
    'rag.ingestion_runs'::regclass,
    to_regclass('drizzle.__drizzle_migrations')
  )
  AND activity.xact_start < clock_timestamp() - interval '30 seconds'
ORDER BY activity.xact_start;
```

Let old transactions finish, repeat the preflight and run `bun run db:migrate`. On a timeout or SIGTERM, hold the runtime rollout, confirm the migrator session has ended and run the new image's `bun run db:verify`. Retry the migration if entries are pending. Verify through `0025` before starting the updated runtimes. For rollback, switch only the Admin runtime and retain the new migrator and schema. Drizzle skips a journaled `0025`. Recreate disposable databases that used an earlier draft of that migration and stop for a forward repair if a persistent target has that draft.

To test backfill on a disposable loopback copy at `0024` whose name contains `test`, run `psql -X "$TEST_DATABASE_URL" -f scripts/test-migration-0025.sql`. The probe runs the actual migration against valid and invalid timestamps and rolls back its changes.

### Retention decision gap

Outbox payloads include contact and booking email bodies, so they contain personal data. No automatic retention or deletion is enabled; pending, failed, dead, and sent rows are all retained. The owner must decide the retention period and whether sent payloads should be deleted or redacted before any cleanup job is implemented. A possible policy is to remove sent rows after 30 days while preserving pending and dead rows for delivery or operator action, but that remains a proposal and requires explicit approval.

### Backup and restore gate

Production rollout remains blocked until an approved backup is restored and verified in isolation. For a custom archive, run each phase in order on a fresh target and stop on the first failure. These flags omit archived ownership, comments and grants. Recreate the intended role grants separately before testing runtime access.

```sh
pg_restore --dbname="$TARGET_DB" --section=pre-data --exit-on-error --no-owner --no-comments --no-acl "$ARCHIVE"
pg_restore --dbname="$TARGET_DB" --section=data --exit-on-error --no-owner --no-comments --no-acl "$ARCHIVE"
pg_restore --dbname="$TARGET_DB" --section=post-data --exit-on-error --no-owner --no-comments --no-acl "$ARCHIVE"
```

This installs source triggers only after archived table data is loaded. A data-only restore into an existing schema with triggers enabled fires RAG enqueue triggers and creates synthetic events. If data-only restore is required, run `pg_restore --dbname="$TARGET_DB" --data-only --disable-triggers --single-transaction "$ARCHIVE"` as a superuser against an isolated target; the single transaction rolls back trigger-state changes if restore fails. Verify all triggers are enabled after success. Never use `session_replication_role` as a shortcut. Verify the restore ordering or trigger-disabled path in isolation, run `bun run db:verify`, and confirm the outbox/RAG tables and constraints. Record the backup timestamp and source version with the deployment evidence. Provision `vector` as a superuser on the isolated target before restoring if the restore role cannot create extensions; do not test restore against production as part of this change.

The disposable trigger/restore proof is `INTEGRATION_OUTBOX_TEST_DATABASE_URL=postgres://.../portfolio_test bun run db:test-outbox`; it requires a loopback test database with pgvector migrations applied and a superuser test role. It covers mixed-version CRUD for projects, knowledge documents, and blog links, source recreation after tombstone, slug rename, concurrency fencing, and restore behavior. Run it before changing this migration or trigger behavior.
