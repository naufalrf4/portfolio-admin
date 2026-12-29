# Admin

Standalone Next.js content/API authority and owner of database migrations. Build with `bun install --frozen-lockfile && bun run build`; migrate with `bun run db:migrate`. Runtime dependencies: PostgreSQL and private RAG API (`RAG_SERVICE_URL`).

GitHub Actions publishes immutable GHCR images from `main`. Configure the repository variables `ADMIN_R2_ACCOUNT_ID` and `ADMIN_R2_BUCKET_NAME` before publishing: Next Image validates the private R2 hostname during the build. `ADMIN_NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN`, `ADMIN_NEXT_PUBLIC_GA_MEASUREMENT_ID`, and `ADMIN_NEXT_PUBLIC_VAPID_PUBLIC_KEY` are optional public build inputs for those client features.

## Guestbook sign-in

The 3D site starts sign-in through `/public-auth/signin`. After authentication, `GET /api/v1/public/auth/3d` returns a single-use code and state to the fixed callback on `3d.naufalrf.net`. Only the 3D Worker exchanges them with the original [S256 verifier](https://www.rfc-editor.org/rfc/rfc7636) via POST at the same Admin endpoint. The signed guestbook session stays in an HttpOnly cookie. Never put a bearer token, email or avatar in this redirect or log the callback query.

The existing `verification_tokens` table holds scoped digests for 90 seconds. A matching exchange consumes its row atomically. No schema or secret changes are needed. The separate legacy `/api/v1/public/auth/complete` route still returns credentials to the original Public site. Its return hosts are restricted to Public and, on local Admin only, the Public development server.

Run `bun run test` for unit coverage. To exercise concurrency, migrate a disposable local PostgreSQL database named `guestbook_test` and run with `GUESTBOOK_DB_TEST=1`, `DATABASE_URL=postgres:///guestbook_test`, an absolute Unix socket directory in `PGHOST` and a test-only auth secret. The database test skips unless explicitly enabled for that socket and database.
