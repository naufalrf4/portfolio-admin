# Admin

Standalone Next.js content/API authority and owner of database migrations. Build with `bun install --frozen-lockfile && bun run build`; migrate with `bun run db:migrate`. Runtime dependencies: PostgreSQL and private RAG API (`RAG_SERVICE_URL`).

GitHub Actions publishes immutable GHCR images from `main`. Configure the repository variables `ADMIN_R2_ACCOUNT_ID` and `ADMIN_R2_BUCKET_NAME` before publishing: Next Image validates the private R2 hostname during the build. `ADMIN_NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN`, `ADMIN_NEXT_PUBLIC_GA_MEASUREMENT_ID`, and `ADMIN_NEXT_PUBLIC_VAPID_PUBLIC_KEY` are optional public build inputs for those client features.

## Guestbook sign-in

The 3D site starts sign-in through `/public-auth/signin`. After authentication, `GET /api/v1/public/auth/3d` returns a single-use code and state to the fixed callback on `3d.naufalrf.net`. Only the 3D Worker exchanges them with the original [S256 verifier](https://www.rfc-editor.org/rfc/rfc7636) via POST at the same Admin endpoint. The signed guestbook session stays in an HttpOnly cookie. Never put a bearer token, email or avatar in this redirect or log the callback query.

The existing `verification_tokens` table holds scoped digests for 90 seconds. A matching exchange consumes its row atomically. No schema or secret changes are needed. The separate legacy `/api/v1/public/auth/complete` route still returns credentials to the original Public site. Its return hosts are restricted to Public and, on local Admin only, the Public development server.

Run `bun run test` for unit coverage. To exercise concurrency, migrate a disposable local PostgreSQL database named `guestbook_test` and run with `GUESTBOOK_DB_TEST=1`, `DATABASE_URL=postgres:///guestbook_test`, an absolute Unix socket directory in `PGHOST` and a test-only auth secret. The database test skips unless explicitly enabled for that socket and database.

## Ranked games

Apply migration `0019_arcade_runs` before serving the new game routes. The browser talks to the 3D Worker, which forwards a fresh Turnstile proof with action `arcade` to `POST /api/v1/public/games/start`. Admin issues the board and a 10-minute credential. Only its digest is stored. The Worker sets the credential as an HttpOnly cookie.

Each `POST /api/v1/public/games/turn` supplies a run ID, credential, round and moves. Admin locks the run, replays the moves against its board and computes the result. An identical retry returns the last result once more without adding points. A wrong board, a different replay, an expired credential or a client-supplied score cannot change that result. These checks limit tampering. They do not prove the player solved a puzzle without help.

`GET /api/v1/public/games/{rush,echo,circuit,sprint}` returns at most ten positive completed scores with public aliases. Aliases do not verify identity. Allowlisted administrators can filter runs and hide or restore eligible results under `/logs/games`. Demo access is read-only. Practice never creates a run.

New runs end after eight rounds or three lost lives. Skyline Sprint submits one move per obstacle. Each move encodes the current lane and whether the runner is standing, jumping or sliding. The server validates the timing and applies the same board rules as practice. Existing four-round results remain visible with their original round count.

Use `ARCADE_DB_TEST=1` with `bun run test` on a separately migrated, disposable PostgreSQL database. The opt-in tests require an explicit loopback `127.0.0.1` URL and a database name beginning with `arcade_test`. Run `bun run db:verify` against the same database. Keep the rules in `packages/contracts/src/arcade.ts` synchronized with the integration repository and the 3D client.

## CV reader

`GET /api/v1/public/cv?page=1` returns a single PNG preview and accessible text. Only the current profile's private resume key is accepted. PDF data, object identifiers and signed URLs stay out of the response. The renderer keeps one in-memory document per process and rejects files over 10 MiB or 12 pages. Run `node scripts/verify-cv-renderer.mjs` after `bun run build` to check native canvas and PDF.js in the standalone output. Docker runs this check before publishing. The original Public site's CV behavior is independent of this route.
