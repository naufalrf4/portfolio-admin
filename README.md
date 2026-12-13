# Admin

Standalone Next.js content/API authority and owner of database migrations. Build with `bun install --frozen-lockfile && bun run build`; migrate with `bun run db:migrate`. Runtime dependencies: PostgreSQL and private RAG API (`RAG_SERVICE_URL`).

GitHub Actions publishes immutable GHCR images from `main`. Configure the repository variables `ADMIN_R2_ACCOUNT_ID` and `ADMIN_R2_BUCKET_NAME` before publishing: Next Image validates the private R2 hostname during the build. `ADMIN_NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN`, `ADMIN_NEXT_PUBLIC_GA_MEASUREMENT_ID`, and `ADMIN_NEXT_PUBLIC_VAPID_PUBLIC_KEY` are optional public build inputs for those client features.

## Integration outbox rollout

Migrations `0019_lean_skaar` through `0025_add_rag_source_revision_registry` add the durable email/RAG outbox, source-write triggers, the RAG revision fence, ingestion idempotency, fenced recovery of stale ingestion attempts, forward repairs for databases that already applied the original `0019` trigger, and a persistent per-source revision registry. The registry backfill takes source-table write locks while reconciling current rows, RAG document revisions, and retained outbox revisions; allow a migration window for this one-time reconciliation. Runtime source mutations then advance one indexed registry row per affected source, rather than scanning outbox history. Registry rows preserve tombstones independently of outbox retention and must not be deleted; no automatic cleanup is configured. The backfill cannot recover a tombstone if both its outbox event and RAG document row were already removed before migration. Admin's indexing confirmation and RAG ingest share the contracts package timestamp validator; numeric strings are rejected before reaching PostgreSQL casts. Apply these migrations with the Admin migrator before starting the updated Admin and RAG runtimes. Rollback may switch the Admin runtime image to the prior version while retaining the forward-only schema; do not reverse these migrations. Old Admin runtime code can continue normal source-table writes because the trigger runs as its migration owner and persists outbox rows without granting the runtime role outbox access. Skip the prior image's `db:verify` during rollback because it rejects a newer schema; trigger-created rows wait until the updated dispatcher returns. Roll forward again with the updated Admin and RAG images. Keep the database backup/restore proof as a production rollout prerequisite.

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

The disposable trigger/restore proof is `INTEGRATION_OUTBOX_TEST_DATABASE_URL=postgres://.../portfolio_test bun run db:test-outbox`; it requires a loopback test database with pgvector migrations applied and a superuser test role. It covers source recreation after tombstone as well as rename and restore behavior. Run it before changing this migration or trigger behavior.
