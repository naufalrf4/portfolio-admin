# Admin

Standalone Next.js content/API authority and owner of database migrations. Build with `bun install --frozen-lockfile && bun run build`; migrate with `bun run db:migrate`. Runtime dependencies: PostgreSQL and private RAG API (`RAG_SERVICE_URL`).

GitHub Actions publishes immutable GHCR images from `main`. Configure the repository variables `ADMIN_R2_ACCOUNT_ID` and `ADMIN_R2_BUCKET_NAME` before publishing: Next Image validates the private R2 hostname during the build. `ADMIN_NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN`, `ADMIN_NEXT_PUBLIC_GA_MEASUREMENT_ID`, and `ADMIN_NEXT_PUBLIC_VAPID_PUBLIC_KEY` are optional public build inputs for those client features.

## Integration outbox rollout

Migrations `0019` through `0027` add the durable email and RAG outbox, ingestion leases, idempotency and the per-source revision registry. The registry preserves tombstones independently of outbox retention. Keep its rows. A tombstone lost from both the outbox and RAG documents before backfill cannot be recovered from those tables.

Migration `0025` reconciles current rows, RAG documents and retained outbox revisions with an explicit time zone. Invalid, zone-less or non-finite revisions stay in the outbox for review. Migration `0026` restricts the registry and helper functions. Migration `0027` captures each delete or rename tombstone when allocated, then publishes successful inserts and updates from the stored row in UTC. Skipped conflicts may leave gaps in revision numbers.

Verify the schema and permissions with the new migrator first. Start the **updated RAG** service, confirm readiness, then start the updated Admin runtime and enable dispatch. To roll back, switch only the Admin runtime. Keep the new schema, migrator, verifier and RAG. An older Admin can still write source rows through owner-run triggers. Queued events wait for the new dispatcher. The old verifier rejects a newer schema.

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
    'rag.documents'::regclass,
    'rag.ingestion_runs'::regclass,
    to_regclass('drizzle.__drizzle_migrations')
  )
  AND activity.xact_start < clock_timestamp() - interval '30 seconds'
ORDER BY activity.xact_start;
```

Let old transactions finish, repeat the preflight and run `bun run db:migrate`. On timeout or SIGTERM, hold the rollout, confirm the migrator session has ended and run the new verifier. Retry if entries are pending. Drizzle skips journaled versions of `0025`. Migration `0027` repairs the triggers for those installations. If a draft already backfilled a zone-less revision, review affected registry entries against trusted source history before rollout. Never lower a watermark automatically.

To test backfill on a disposable loopback copy at `0024` whose name contains `test`, run `psql -X "$TEST_DATABASE_URL" -f scripts/test-migration-0025.sql`. The probe runs the actual migration against valid and invalid timestamps and rolls back its changes.

### Permission gate for upgrades and restores

Run the new migrator's `db:verify` against the target as owner after applying the intended grants. Export `ADMIN_APP_ROLE` and `RAG_APP_ROLE` as the two distinct runtime login names. The current Admin dispatcher needs SELECT, INSERT and UPDATE on `public.integration_outbox`. Grant these directly to that role without grant options. RAG and a separate legacy source-only role require no outbox access. Keep function execution, trigger management, registry writes and outbox deletion with the owner. Never run a runtime as the owner or a superuser.

```sh
set -eu
: "${ADMIN_APP_ROLE:?Admin login required}" "${RAG_APP_ROLE:?RAG login required}"
export ADMIN_APP_ROLE RAG_APP_ROLE
DATABASE_URL="$TARGET_DB" bun run db:verify
```

Require verification through `0027` **and** the message `Admin and RAG runtime privileges verified`. Without both names the verifier checks the journal and protected object grants only, allowing an owner-only test database. It rejects undeclared outbox grants. Stop on unexpected grants, role membership, disabled triggers or trigger filters. Resolve the cause and retry before starting services.

### Contact reply retries

Both contact reply forms send the existing `Idempotency-Key` header. While the page stays mounted, retrying the same unconfirmed subject and message for a contact reuses its key. Editing the submitted draft or sending again after acknowledgement creates a new key. A reload or another tab starts a new attempt. Check the outbox before resending after a lost response across sessions. SMTP delivery can still repeat if the provider accepts mail but loses the acknowledgement.

### Retention decision gap

Outbox payloads include contact and booking email bodies, so they contain personal data. No automatic retention or deletion is enabled; pending, failed, dead, and sent rows are all retained. The owner must decide the retention period and whether sent payloads should be deleted or redacted before any cleanup job is implemented. A possible policy is to remove sent rows after 30 days while preserving pending and dead rows for delivery or operator action, but that remains a proposal and requires explicit approval.

### Backup and restore gate

Production rollout remains blocked until an approved backup is restored and verified in isolation. Set `TARGET_DB` to the restore owner's URL for a fresh, private database. Preinstall pgvector if needed. Before any import, revoke CONNECT on the target database from PUBLIC and all non-owner logins, and confirm there are no other clients. Keep network access restricted throughout, including for superusers. The isolation check below fails if PUBLIC or any other non-superuser login can connect. If a runtime had access during restore, discard the isolated copy and repeat from the trusted backup. Revocation alone cannot repair a modified registry.

The commands omit ownership, comments and ACLs so a restore can succeed without source roles. **`--no-acl` removes archived revocations.** Replay the idempotent `0026` revocations even when already journaled. Drizzle skips journaled migrations.

```sh
set -eu
psql -X -v ON_ERROR_STOP=1 "$TARGET_DB" -f scripts/verify-rag-restore-isolation.sql
pg_restore --dbname="$TARGET_DB" --section=pre-data --exit-on-error --no-owner --no-comments --no-acl "$ARCHIVE"
pg_restore --dbname="$TARGET_DB" --section=data --exit-on-error --no-owner --no-comments --no-acl "$ARCHIVE"
pg_restore --dbname="$TARGET_DB" --section=post-data --exit-on-error --no-owner --no-comments --no-acl "$ARCHIVE"
DATABASE_URL="$TARGET_DB" bun run db:migrate
psql -X --single-transaction -v ON_ERROR_STOP=1 "$TARGET_DB" -f drizzle/0026_restrict_rag_revision_access.sql
psql -X -v ON_ERROR_STOP=1 "$TARGET_DB" -f scripts/verify-rag-restore-isolation.sql
```

With CONNECT still restricted, apply the intended object grants and run the [permission gate](#permission-gate-for-upgrades-and-restores). Compare registry rows, event IDs and payloads with the backup. Only after these checks pass, grant CONNECT to the two runtime logins. Keep services stopped while checking their actual connections. Set `ADMIN_APP_DB` and `RAG_APP_DB` to the same isolated database using the respective runtime logins.

```sh
set -eu
psql -X -v ON_ERROR_STOP=1 "$ADMIN_APP_DB" -c "SET portfolio.runtime = 'admin'" -f scripts/verify-rag-restore.sql
psql -X -v ON_ERROR_STOP=1 "$RAG_APP_DB" -c "SET portfolio.runtime = 'rag'" -f scripts/verify-rag-restore.sql
```

Stop on any failure. Correct unexpected grants or role membership before retrying verification. Compare the outbox event count to the backup, check constraints, and record the backup timestamp and source version. A runtime rollback retains these revocations and the new migrator.

The phased restore installs triggers after data load. A data-only restore into an existing schema can enqueue synthetic events. If required, run `pg_restore --dbname="$TARGET_DB" --data-only --disable-triggers --single-transaction "$ARCHIVE"` as a superuser on an isolated target, then repeat the owner migration, permission and runtime checks above. The single transaction restores trigger state on failure. Never bypass triggers with `session_replication_role`.

The disposable trigger/restore proof is `INTEGRATION_OUTBOX_TEST_DATABASE_URL=postgres://.../portfolio_test bun run db:test-outbox`; it requires a loopback test database with pgvector migrations applied and a superuser test role. It covers mixed-version CRUD for projects, knowledge documents, and blog links, source recreation after tombstone, slug rename, concurrency fencing, and restore behavior. Run it before changing this migration or trigger behavior.
