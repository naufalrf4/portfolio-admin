import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { withMigrationLockTimeout } from './migration-connection';
import { managedOwnership, printOwnershipPlan } from './managed-ownership';
import { runtimeRoles, verifyDatabaseAccess, verifyLogins, verifyTableAccess } from './runtime-roles';

// Compares the drizzle journal on disk against drizzle.__drizzle_migrations in
// the database. A migration that exists in git but never reached the database is
// invisible until app code hits the missing relation at runtime (Postgres
// 42P01) — which is exactly how notification_channels went missing in
// production while every build stayed green.

type JournalEntry = {
  readonly idx: number;
  readonly tag: string;
  readonly when: number;
};

type Journal = {
  readonly entries: readonly JournalEntry[];
};

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.error('db:verify failed: DATABASE_URL is not set');
  process.exit(1);
}

const journalPath = join(import.meta.dir, '..', 'drizzle', 'meta', '_journal.json');
const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as Journal;
const sql = postgres(withMigrationLockTimeout(databaseUrl), { max: 1, onnotice: () => {} });
const preflight = process.argv.includes('--preflight');
const isolatedCutover = process.argv.includes('--isolated-cutover');
const isolatedRestore = process.argv.includes('--isolated-restore');
const ownershipPlan = process.argv.includes('--ownership-plan');

try {
  const flags = process.argv.slice(2);
  if (flags.some(flag => !['--preflight', '--isolated-cutover', '--isolated-restore', '--ownership-plan'].includes(flag))
      || ((ownershipPlan || isolatedRestore) && flags.length !== 1)) {
    throw new Error('Invalid verification mode. Use one documented database command.');
  }
  const roles = runtimeRoles();
  await sql.begin('read only', async (tx) => {
    const migration = await verifyLogins(tx, roles, ownershipPlan);
    const [state] = await tx`
      SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS journal,
             to_regclass('public.rag_source_revisions') IS NOT NULL AS registry,
             EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector'
                     AND extnamespace = 'public'::regnamespace) AS vector,
             current_setting('server_version_num')::int >= 140000 AS supported
    `;
    if (!state?.supported) throw new Error('Migration requires PostgreSQL 14 or later.');
    if (!state.vector) throw new Error('Have the database administrator install pgvector in public before rollout.');
    const applied = state.journal
      ? await tx<{ created_at: string; hash: string }[]>`
          SELECT created_at, hash FROM drizzle.__drizzle_migrations ORDER BY created_at
        `
      : [];
    console.error(`Migrations applied: ${applied.length}/${journal.entries.length}`);
    if (applied.length > journal.entries.length) throw new Error('Database is ahead of this checkout.');
    for (const [index, row] of applied.entries()) {
      const entry = journal.entries[index];
      if (!entry || String(row.created_at) !== String(entry.when)) {
        throw new Error(`Unexpected migration history at position ${index}. Stop and inspect the journal.`);
      }
      if (entry.idx === 25) {
        const file = join(import.meta.dir, '..', 'drizzle', `${entry.tag}.sql`);
        const hash = createHash('sha256').update(readFileSync(file)).digest('hex');
        if (row.hash !== hash) {
          throw new Error('Draft or unknown 0025 hash. Review the registry and retained revisions before a forward repair.');
        }
      }
    }
    if (state.registry !== (applied.length > 25)) {
      throw new Error('Revision registry and 0025 journal entry disagree.');
    }
    const last = journal.entries[applied.length - 1]?.idx ?? -1;
    if (ownershipPlan) return printOwnershipPlan(tx, migration, last);
    if (last >= 18) await managedOwnership(tx, last, migration);
    if (last >= 28) {
      const [constraint] = await tx`
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.rag_source_revisions'::regclass
          AND conname = 'rag_source_revisions_finite' AND contype = 'c' AND convalidated
          AND pg_get_expr(conbin, conrelid) = 'isfinite(source_revision)'
      `;
      if (!constraint) throw new Error('Missing or invalid finite RAG revision constraint.');
    } else if (state.registry) {
      const invalid = await tx`SELECT 1 FROM public.rag_source_revisions WHERE NOT isfinite(source_revision) LIMIT 1`;
      if (invalid.length) throw new Error('Non-finite RAG source registry entry. Reconcile the affected revisions before migration.');
    }
    if (isolatedRestore) {
      await tx.file(new URL('./verify-rag-restore-isolation.sql', import.meta.url));
    } else {
      // An initial automatic startup must not migrate the outbox with clients
      // still connected. Subsequent preflight runs allow the two runtime logins.
      const isolate = isolatedCutover || (preflight && applied.length < journal.entries.length);
      await verifyDatabaseAccess(tx, roles, isolate ? 'cutover' : preflight ? 'preflight' : 'startup');
    }
    if (preflight) return;
    if (applied.length < journal.entries.length) {
      throw new Error(`Pending migrations starting at ${journal.entries[applied.length]?.tag}. Run db:migrate.`);
    }
    await tx`SELECT set_config('portfolio.admin_role', ${roles.admin}, true)`;
    await tx.file(new URL('./verify-rag-acl.sql', import.meta.url));
    for (const kind of ['admin', 'rag'] as const) {
      await tx`SELECT set_config('portfolio.checked_role', ${roles[kind]}, true),
                      set_config('portfolio.runtime', ${kind}, true)`;
      await tx.file(new URL('./verify-rag-restore.sql', import.meta.url));
      await verifyTableAccess(tx, kind, roles[kind]);
    }
  });
  if (isolatedCutover || isolatedRestore) {
    console.log('Isolation checks passed. Keep clients stopped until db:verify succeeds without flags.');
  } else if (!ownershipPlan) {
    console.log(preflight ? 'Migration preflight passed' : 'db:verify ok: Admin and RAG runtime privileges verified');
  }
} catch (error) {
  console.error('db:verify FAILED:', error instanceof Error ? error.message : 'Database verification failed');
  process.exitCode = 1;
} finally {
  await sql.end();
}
