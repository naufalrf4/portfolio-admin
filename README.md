# Admin

Standalone Next.js content/API authority and owner of database migrations. Build with `bun install --frozen-lockfile && bun run build`; migrate with `bun run db:migrate`. Runtime dependencies: PostgreSQL and private RAG API (`RAG_SERVICE_URL`).

GitHub Actions publishes immutable GHCR images from `main`. Configure the repository variables `ADMIN_R2_ACCOUNT_ID` and `ADMIN_R2_BUCKET_NAME` before publishing: Next Image validates the private R2 hostname during the build. `ADMIN_NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN`, `ADMIN_NEXT_PUBLIC_GA_MEASUREMENT_ID`, and `ADMIN_NEXT_PUBLIC_VAPID_PUBLIC_KEY` are optional public build inputs for those client features.

## Integration outbox rollout

Migrations `0019_lean_skaar` through `0026_restrict_rag_revision_access` add the durable email/RAG outbox, source-write triggers, the RAG revision fence, ingestion idempotency, fenced recovery of stale ingestion attempts, forward repairs for databases that already applied the original `0019` trigger, and a persistent per-source revision registry. The registry backfill reconciles current rows, RAG document revisions, and valid retained outbox revisions; invalid or non-finite manual outbox revisions are ignored by the backfill and remain available for operator review. Runtime source mutations then advance one indexed registry row per affected source, rather than scanning outbox history. Registry rows preserve tombstones independently of outbox retention and must not be deleted; no automatic cleanup is configured. The backfill cannot recover a tombstone if both its outbox event and RAG document row were already removed before migration. Admin's indexing confirmation and RAG ingest share the contracts package timestamp validator; numeric and infinite values are rejected before reaching PostgreSQL casts. Migration `0026` revokes public access to the revision helper, both trigger functions and the registry. Only the migration owner installs triggers. Apply and verify migrations before starting updated runtimes. Confirm RAG readiness before enabling the dispatcher. Rollback may switch the Admin runtime image to the prior version while retaining the forward-only schema; do not reverse these migrations. Old Admin runtime code can continue normal source-table writes because the trigger runs as its migration owner and persists outbox rows without granting the runtime role outbox access. Skip the prior image's `db:verify` during rollback because it rejects a newer schema; trigger-created rows wait until the updated dispatcher returns. Roll forward again with the updated Admin and RAG images. Keep the database backup/restore proof as a production rollout prerequisite.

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

Let old transactions finish, repeat the preflight and run `bun run db:migrate`. On a timeout or SIGTERM, hold the runtime rollout, confirm the migrator session has ended and run the new image's `bun run db:verify`. Retry the migration if entries are pending. Verify through `0026` before starting the updated runtimes. For rollback, switch only the Admin runtime and retain the new migrator and schema. Drizzle skips a journaled `0025`. Recreate disposable databases that used an earlier draft of that migration and stop for a forward repair if a persistent target has that draft.

To test backfill on a disposable loopback copy at `0024` whose name contains `test`, run `psql -X "$TEST_DATABASE_URL" -f scripts/test-migration-0025.sql`. The probe runs the actual migration against valid and invalid timestamps and rolls back its changes.

### Retention decision gap

Outbox payloads include contact and booking email bodies, so they contain personal data. No automatic retention or deletion is enabled; pending, failed, dead, and sent rows are all retained. The owner must decide the retention period and whether sent payloads should be deleted or redacted before any cleanup job is implemented. A possible policy is to remove sent rows after 30 days while preserving pending and dead rows for delivery or operator action, but that remains a proposal and requires explicit approval.

### Backup and restore gate

Production rollout remains blocked until an approved backup is restored and verified in isolation. Use a fresh, isolated database with application connections blocked throughout restoration. Set `TARGET_DB` to its **restore owner** PostgreSQL URL. Use a dedicated owner distinct from both runtime roles. Preinstall pgvector if that owner cannot create extensions.

The commands below omit archived ownership, comments and ACLs so a restore can succeed without the source roles. **`--no-acl` also removes archived revocations.** PostgreSQL grants function execution to `PUBLIC` by default. Replay the idempotent `0026` revocations even when the restored journal already contains `0026`. Drizzle would skip it, and `db:verify` checks only the journal.

```sh
set -eu
pg_restore --dbname="$TARGET_DB" --section=pre-data --exit-on-error --no-owner --no-comments --no-acl "$ARCHIVE"
pg_restore --dbname="$TARGET_DB" --section=data --exit-on-error --no-owner --no-comments --no-acl "$ARCHIVE"
pg_restore --dbname="$TARGET_DB" --section=post-data --exit-on-error --no-owner --no-comments --no-acl "$ARCHIVE"
DATABASE_URL="$TARGET_DB" bun run db:migrate
psql -X --single-transaction -v ON_ERROR_STOP=1 "$TARGET_DB" -f drizzle/0026_restrict_rag_revision_access.sql
DATABASE_URL="$TARGET_DB" bun run db:verify
```

After these steps, provision only the intended target grants. Keep application traffic stopped. Set `ADMIN_APP_DB` and `RAG_APP_DB` to the same isolated database using the respective runtime logins. Check each role after grants, including inherited access. The check rejects direct execution of any of the three privileged functions, registry writes, and missing or disabled source triggers.

```sh
set -eu
for runtime_db in "$ADMIN_APP_DB" "$RAG_APP_DB"; do
  psql -X -v ON_ERROR_STOP=1 "$runtime_db" -f scripts/verify-rag-restore.sql
done
```

Stop on any failure. Correct unexpected grants or role membership before retrying verification. Compare the outbox event count to the backup, check constraints, and record the backup timestamp and source version. A runtime rollback retains these revocations and the new migrator.

The phased restore installs triggers after data load. A data-only restore into an existing schema can enqueue synthetic events. If required, run `pg_restore --dbname="$TARGET_DB" --data-only --disable-triggers --single-transaction "$ARCHIVE"` as a superuser on an isolated target, then repeat the owner migration, permission and runtime checks above. The single transaction restores trigger state on failure. Never bypass triggers with `session_replication_role`.

The disposable trigger/restore proof is `INTEGRATION_OUTBOX_TEST_DATABASE_URL=postgres://.../portfolio_test bun run db:test-outbox`; it requires a loopback test database with pgvector migrations applied and a superuser test role. It covers mixed-version CRUD for projects, knowledge documents, and blog links, source recreation after tombstone, slug rename, concurrency fencing, and restore behavior. Run it before changing this migration or trigger behavior.
