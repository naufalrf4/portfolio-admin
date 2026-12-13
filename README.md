# Admin

Standalone Next.js content/API authority and owner of database migrations. Build with `bun install --frozen-lockfile && bun run build`; migrate with `bun run db:migrate`. Runtime dependencies: PostgreSQL and private RAG API (`RAG_SERVICE_URL`).

GitHub Actions publishes immutable GHCR images from `main`. Configure the repository variables `ADMIN_R2_ACCOUNT_ID` and `ADMIN_R2_BUCKET_NAME` before publishing: Next Image validates the private R2 hostname during the build. `ADMIN_NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN`, `ADMIN_NEXT_PUBLIC_GA_MEASUREMENT_ID`, and `ADMIN_NEXT_PUBLIC_VAPID_PUBLIC_KEY` are optional public build inputs for those client features.

## Integration outbox rollout

Migration `0019_lean_skaar` adds the durable email/RAG outbox and source-write triggers; `0020_aberrant_lady_bullseye` adds the RAG revision fence; `0021_silky_raider` adds the RAG ingestion idempotency key. Apply all three with the Admin migrator before starting the updated Admin and RAG runtimes. Rollback may switch the Admin runtime image to the prior version while retaining the forward-only schema through 0021; do not reverse these migrations. On a disposable PostgreSQL 18.6 database, the prior Admin checkout's migrator completed without applying new migrations against schema 0021, while its `db:verify` correctly rejected the database as ahead (19 migrations on disk, 22 applied). Skip the prior image's verifier during runtime rollback; old code ignores the additive outbox and trigger-created rows remain pending until the updated runtime is restored. Roll forward again with the 0021-capable image and dispatcher. Keep the database backup/restore proof as a production rollout prerequisite.

Outbox payloads include contact and booking email bodies, so they contain personal data. Automatic retention is intentionally not enabled. Pending, failed, dead, and sent rows remain until the owner sets a retention policy; a candidate policy is deleting sent rows after 30 days while retaining pending and dead rows for operator action.
