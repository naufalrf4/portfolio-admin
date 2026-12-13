import type { TransactionSql } from 'postgres';
import { access } from './runtime-roles';

// Scope the handoff to objects used by the app and its migrations. The database,
// public schema, pgvector, unrelated tables and dormant Prisma tables stay put.
export async function managedOwnership(tx: TransactionSql, last: number, expected: string) {
  const tables = [
    'drizzle.__drizzle_migrations',
    ...Object.values(access.admin).flat()
      .filter(name => name !== 'integration_outbox' || last >= 19)
      .map(name => `public."${name}"`),
    ...Object.values(access.rag).flat().map(name => `rag."${name}"`),
  ];
  if (last >= 25) tables.push('public.rag_source_revisions');
  const objects = [
    ...['drizzle', 'rag'].map(name => ({ kind: 'SCHEMA', name })),
    ...['BookingStatus', 'SlotStatus', 'UserRole'].map(name => ({ kind: 'TYPE', name: `public."${name}"` })),
    ...tables.map(name => ({ kind: 'TABLE', name })),
    { kind: 'SEQUENCE', name: 'drizzle.__drizzle_migrations_id_seq' },
  ];
  if (last >= 19) objects.push({ kind: 'FUNCTION', name: 'public.enqueue_rag_content_change()' });
  if (last >= 23) objects.push({ kind: 'FUNCTION', name: 'public.advance_rag_source_updated_at()' });
  if (last >= 25) objects.push({ kind: 'FUNCTION', name: 'public.advance_rag_source_revision(text,text,timestamptz)' });

  const wrong = await tx`
    SELECT kind, name FROM jsonb_to_recordset(${tx.json(objects)}::jsonb) AS obj(kind text, name text)
    WHERE pg_get_userbyid(CASE kind
      WHEN 'SCHEMA' THEN (SELECT nspowner FROM pg_namespace WHERE oid = to_regnamespace(obj.name))
      WHEN 'TYPE' THEN (SELECT typowner FROM pg_type WHERE oid = to_regtype(obj.name) AND typtype = 'e')
      WHEN 'TABLE' THEN (SELECT relowner FROM pg_class WHERE oid = to_regclass(obj.name) AND relkind = 'r')
      WHEN 'SEQUENCE' THEN (SELECT relowner FROM pg_class WHERE oid = to_regclass(obj.name)
        AND oid = pg_get_serial_sequence('drizzle.__drizzle_migrations', 'id')::regclass)
      WHEN 'FUNCTION' THEN (SELECT proowner FROM pg_proc WHERE oid = to_regprocedure(obj.name))
    END)::text IS DISTINCT FROM ${expected}
  `;
  if (wrong.length) {
    throw new Error(`Missing object or unexpected owner: ${wrong.map(row => row.name).join(', ')}`);
  }
  return objects;
}

// Print only. The operator reviews the statements before a DBA uses them in
// one transaction. PostgreSQL transfers the serial sequence with its table.
export async function printOwnershipPlan(tx: TransactionSql, migration: string, last: number) {
  const legacy = process.env.LEGACY_ROLE;
  if (last !== 18 || !legacy || legacy === migration) {
    throw new Error('Ownership proposal requires a 0018 database and a distinct LEGACY_ROLE.');
  }
  const objects = await managedOwnership(tx, last, legacy);
  console.log("SET LOCAL lock_timeout = '5s';");
  for (const { kind, name } of objects) {
    if (kind !== 'SEQUENCE') console.log(`ALTER ${kind} ${name} OWNER TO "${migration}";`);
  }
}
