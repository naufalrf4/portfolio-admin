# Admin

Standalone Next.js content/API authority and owner of database migrations. Build with `bun install --frozen-lockfile && bun run build`; migrate with `bun run db:migrate`. Runtime dependencies: PostgreSQL and private RAG API (`RAG_SERVICE_URL`).

GitHub Actions publishes immutable GHCR images from `main`. Configure the repository variables `ADMIN_R2_ACCOUNT_ID` and `ADMIN_R2_BUCKET_NAME` before publishing: Next Image validates the private R2 hostname during the build. `ADMIN_NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN`, `ADMIN_NEXT_PUBLIC_GA_MEASUREMENT_ID`, and `ADMIN_NEXT_PUBLIC_VAPID_PUBLIC_KEY` are optional public build inputs for those client features.

## Integration outbox rollout

Migrations `0019_lean_skaar` through `0025_add_rag_source_revision_registry` add the durable email/RAG outbox, source-write triggers, the RAG revision fence, ingestion idempotency, fenced recovery of stale ingestion attempts, forward repairs for databases that already applied the original `0019` trigger, and a persistent per-source revision registry. The registry backfill reconciles current rows, RAG document revisions, and valid retained outbox revisions; invalid or non-finite manual outbox revisions are ignored by the backfill and remain available for operator review. Runtime source mutations then advance one indexed registry row per affected source, rather than scanning outbox history. Registry rows preserve tombstones independently of outbox retention and must not be deleted; no automatic cleanup is configured. The backfill cannot recover a tombstone if both its outbox event and RAG document row were already removed before migration. Admin's indexing confirmation and RAG ingest share the contracts package timestamp validator; numeric and infinite values are rejected before reaching PostgreSQL casts. Apply these migrations with the Admin migrator before starting the updated Admin and RAG runtimes. Rollback may switch the Admin runtime image to the prior version while retaining the forward-only schema; do not reverse these migrations. Old Admin runtime code can continue normal source-table writes because the trigger runs as its migration owner and persists outbox rows without granting the runtime role outbox access. Skip the prior image's `db:verify` during rollback because it rejects a newer schema; trigger-created rows wait until the updated dispatcher returns. Roll forward again with the updated Admin and RAG images. Keep the database backup/restore proof as a production rollout prerequisite.

### Revision registry migration window

Run migrations through `bun run db:migrate`; its wrapper adds PostgreSQL's `options=-c lock_timeout=5s` connection startup setting so every Drizzle migration transaction, including `0019` through `0024`, has a bounded lock wait. `0025` also sets the same transaction-local timeout as a safeguard when run directly. Its backfill holds `SHARE` locks on the Admin source tables, integration outbox, and RAG documents: reads continue, while source writes and outbox/RAG writes queue during this one-time reconciliation. After backfill, it upgrades the source-table locks to `ACCESS EXCLUSIVE` only to replace triggers; a reader that prevents this brief upgrade causes the migration transaction to roll back.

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
    'public.integration_outbox'::regclass,
    'rag.documents'::regclass
  )
  AND activity.xact_start < clock_timestamp() - interval '30 seconds'
ORDER BY activity.xact_start;
```

Resolve long transactions shown by the preflight, then run `bun run db:migrate` in a quiet window. Do not bypass the wrapper with `drizzle-kit migrate`. If PostgreSQL reports a lock timeout, let the old transaction finish, rerun the preflight, and retry the same migrator command; Drizzle records the migration only after the transaction commits, so a timed-out attempt leaves no partial schema or trigger replacement. Confirm success with `bun run db:verify`. A successful backfill queues source/outbox/RAG writes until commit; plan that brief write pause even though readers remain available through the backfill. The backfill uses a temporary safe timestamp parser rather than PostgreSQL 16-only `pg_input_is_valid`, preserving support for earlier server versions.

### Retention decision gap

Outbox payloads include contact and booking email bodies, so they contain personal data. No automatic retention or deletion is enabled; pending, failed, dead, and sent rows are all retained. The owner must decide the retention period and whether sent payloads should be deleted or redacted before any cleanup job is implemented. A possible policy is to remove sent rows after 30 days while preserving pending and dead rows for delivery or operator action, but that remains a proposal and requires explicit approval.

### Backup and restore gate

Production backup and restore have not been demonstrated for this schema, so rollout remains blocked until an approved backup is restored in an isolated non-production database and verified. Prefer a fresh isolated target and restore a custom-format archive in PostgreSQL phases as the target database owner. For a non-superuser restore, suppress archived ownership and comments:

```sh
pg_restore --dbname="$TARGET_DB" --section=pre-data --no-owner --no-comments "$ARCHIVE"
pg_restore --dbname="$TARGET_DB" --section=data --no-owner --no-comments "$ARCHIVE"
pg_restore --dbname="$TARGET_DB" --section=post-data --no-owner --no-comments "$ARCHIVE"
```

This installs source triggers only after archived table data is loaded. A data-only restore into an existing schema with triggers enabled fires RAG enqueue triggers and creates synthetic events. If data-only restore is required, run `pg_restore --dbname="$TARGET_DB" --data-only --disable-triggers --single-transaction "$ARCHIVE"` as a superuser against an isolated target; the single transaction rolls back trigger-state changes if restore fails. Verify all triggers are enabled after success. Never use `session_replication_role` as a shortcut. Verify the restore ordering or trigger-disabled path in isolation, run `bun run db:verify`, and confirm the outbox/RAG tables and constraints. Record the backup timestamp and source version with the deployment evidence. Provision `vector` as a superuser on the isolated target before restoring if the restore role cannot create extensions; do not test restore against production as part of this change.

The disposable trigger/restore proof is `INTEGRATION_OUTBOX_TEST_DATABASE_URL=postgres://.../portfolio_test bun run db:test-outbox`; it requires a loopback test database with pgvector migrations applied and a superuser test role. It covers mixed-version CRUD for projects, knowledge documents, and blog links, source recreation after tombstone, slug rename, concurrency fencing, and restore behavior. Run it before changing this migration or trigger behavior.
