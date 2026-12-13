import { strict as assert } from 'node:assert';
import { mock } from 'bun:test';
import { NextRequest } from 'next/server';
import postgres from 'postgres';

const databaseUrl = process.env.INTEGRATION_OUTBOX_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('Set INTEGRATION_OUTBOX_TEST_DATABASE_URL.');
const url = new URL(databaseUrl);
if (
  !['localhost', '127.0.0.1', '::1'].includes(url.hostname.replace(/^\[|\]$/g, '')) ||
  !decodeURIComponent(url.pathname.slice(1)).includes('test')
) {
  throw new Error('A disposable loopback test database is required.');
}

// Run in a separate process. Only the session check is stubbed. The route,
// Drizzle transaction and unique outbox key use the disposable database.
process.env.DATABASE_URL = databaseUrl;
mock.module('@/lib/api/middleware/auth', () => ({
  withAdminAuth: (handler: unknown) => handler,
  withAdminAuthContext: (handler: unknown) => handler,
}));
const { PATCH } = await import('../src/app/api/v1/admin/contacts/[id]/route');
const { POST } = await import('../src/app/api/v1/admin/knowledge/[id]/ingest/route');
const { knowledgeDocsService } = await import('../src/lib/api/handlers/knowledge-docs.service');
const { db } = await import('../src/lib/db');
const sql = postgres(databaseUrl);
const id = crypto.randomUUID();

async function send(key: string, message: string, loseResponse = false, expectedStatus = 200) {
  const request = new NextRequest(`http://localhost/api/v1/admin/contacts/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ replySubject: 'Subject', replyMessage: message }),
  });
  const response = await PATCH(request, { params: Promise.resolve({ id }) });
  if (loseResponse) throw new Error('Lost response after PATCH');
  assert.equal(response.status, expectedStatus);
  const { data } = await response.json();
  return data;
}

try {
  await sql`
    INSERT INTO contact_forms (id, name, email, message, "ipHash", "updatedAt")
    VALUES (${id}, 'Fixture', 'contact@example.invalid', 'Question', 'fixture', now())
  `;
  await assert.rejects(send('a', 'First', true), /Lost response/);
  const [first] = await sql`SELECT metadata FROM contact_forms WHERE id = ${id}`;
  assert.equal(first?.metadata.reply.message, 'First');
  const second = await send('b', 'Second');
  assert.equal(second.metadata.reply.message, 'Second');
  const replay = await send('a', 'First');
  assert.deepEqual(replay, second, 'Replaying A must leave B untouched');
  await send('a', 'Different payload', false, 409);
  const [contact] = await sql`SELECT metadata FROM contact_forms WHERE id = ${id}`;
  assert.equal(contact?.metadata.reply.message, 'Second');
  const rows = await sql`SELECT id FROM integration_outbox WHERE idempotency_key LIKE ${`contact-reply:${id}:%`}`;
  assert.equal(rows.length, 2);
  console.log('Contact replies A, B, retry A preserved B and queued exactly two events.');

  const ingest = () => POST(
    new NextRequest(`http://localhost/api/v1/admin/knowledge/${id}/ingest`, { method: 'POST' }),
    { params: Promise.resolve({ id }) }
  );
  assert.equal((await ingest()).status, 404);
  await sql`
    INSERT INTO knowledge_docs (id, filename, content, "updatedAt")
    VALUES (${id}, ${id + '.md'}, 'original', now())
  `;
  const doc = await knowledgeDocsService.getById(id);
  assert.ok(doc);
  await knowledgeDocsService.markIndexed(id, doc.updatedAt);
  const same = await knowledgeDocsService.update(id, { content: doc.content });
  assert.equal(same.indexed, true, 'An unchanged save must keep the indexed flag');
  assert.equal(same.updatedAt, doc.updatedAt);
  const queued = await ingest();
  assert.equal(queued.status, 200);
  assert.equal((await queued.json()).data.queued, true);
  const [event] = await sql`
    SELECT payload FROM integration_outbox WHERE idempotency_key LIKE ${`manual-knowledge-ingest:${id}:%`}
  `;
  assert.equal(event?.payload.sourceRevision, new Date(doc.updatedAt).toISOString());
  const changed = await knowledgeDocsService.update(id, { content: 'changed' });
  assert.equal(changed.indexed, false);
  assert.equal(await knowledgeDocsService.markIndexed(id, doc.updatedAt), null);
  const jobs = await sql`SELECT id FROM integration_outbox WHERE payload->>'documentId' = ${id}`;
  assert.equal(jobs.length, 3, 'Only create, manual ingest and a real change should enqueue');
  console.log('Manual knowledge ingestion preserved the locked revision and stale confirmations were rejected.');
} finally {
  await sql`DELETE FROM knowledge_docs WHERE id = ${id}`;
  await sql`DELETE FROM integration_outbox WHERE payload->>'documentId' = ${id}`;
  await sql`DELETE FROM rag_source_revisions WHERE source_type = 'knowledge' AND source_ref = ${id}`;
  await sql`DELETE FROM integration_outbox WHERE idempotency_key LIKE ${`contact-reply:${id}:%`}`;
  await sql`DELETE FROM contact_forms WHERE id = ${id}`;
  await sql.end();
  await db.$client.end();
}
