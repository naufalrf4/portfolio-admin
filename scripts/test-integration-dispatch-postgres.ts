import { strict as assert } from 'node:assert';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mock, spyOn } from 'bun:test';
import { NextRequest } from 'next/server';
import postgres from 'postgres';
import { retryDeadEvent } from './retry-integration-event';

const url = new URL(process.env.INTEGRATION_OUTBOX_TEST_DATABASE_URL ?? '');
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !decodeURIComponent(url.pathname.slice(1)).includes('test') || url.search) {
  throw new Error('Use an empty, disposable loopback test database.');
}
process.env.DATABASE_URL = url.href;
const sql = postgres(url.href);
const id = crypto.randomUUID();
const email = `${id}@example.test`;
const calendarId = 'fixture-calendar';
const delivered: string[] = [];
const cancelled: string[] = [];
const insertIds: string[] = [];
const notices: unknown[] = [];

// Only the database is real. No third-party calls, credentials or user sessions.
process.env.NEXTAUTH_URL = 'http://localhost:3001';
process.env.NEXTAUTH_SECRET = id;
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_SECRET = 'fixture';
const iv = randomBytes(12);
const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(id).digest(), iv);
const encrypted = Buffer.concat([cipher.update('fixture'), cipher.final()]);
const token = [iv, cipher.getAuthTag(), encrypted].map(b => b.toString('base64url')).join('.');
mock.module('googleapis', () => ({ google: {
  auth: { OAuth2: class { setCredentials() {} } },
  calendar: () => ({ events: {
    async insert({ requestBody }: { requestBody: { id: string } }) {
      insertIds.push(requestBody.id);
      if (insertIds.length === 1) throw new Error('Fixture lost response after acceptance');
      throw { response: { status: 409 } };
    },
    async get({ eventId }: { eventId: string }) {
      assert.equal(eventId, insertIds[0]);
      return { data: {
        id: eventId, extendedProperties: { private: { bookingId: id } },
        htmlLink: 'https://calendar.example.test/invite', hangoutLink: 'https://meet.example.test/room',
      } };
    },
    async patch({ eventId }: { eventId: string }) {
      cancelled.push(eventId);
      throw { response: { status: 410 } };
    },
  } }),
} }));
mock.module('@/lib/api/middleware/auth', () => ({ withAdminAuth: (fn: unknown) => fn }));
mock.module('@/lib/services/notificationService', () => ({
  notificationService: { enqueue: (_type: string, payload: unknown) => notices.push(payload) },
}));
mock.module('@/lib/utils/logger', () => ({ logger: { warn() {}, error() {}, info() {} } }));
let emailEffect = async (html: string) => { delivered.push(html); };
mock.module('@/lib/services/emailService', () => ({
  emailService: { sendQueuedEmail: ({ html }: { html: string }) => emailEffect(html) },
}));
mock.module('@/lib/services/ragIngest', () => ({ dispatchRagIngest: async () => ({ ok: true }) }));

const { db } = await import('../src/lib/db');
const { PATCH } = await import('../src/app/api/v1/admin/bookings/[id]/status/route');
const { dispatchIntegrationOutbox } = await import('../src/lib/services/integrationDispatch');
const outbox = await import('../src/lib/services/integrationOutbox');
const { bookingsService } = await import('../src/lib/api/handlers/bookings.service');
const { aboutService } = await import('../src/lib/api/handlers/about.service');
const { contentExportService } = await import('../src/lib/api/handlers/content-export.service');
let gaReady = false;
mock.module('@/lib/analytics/ga4', () => ({
  getGaOverview: async () => gaReady ? { uniqueVisitors: 1 } : null,
  getGaDashboardSummary: async () => null,
  getGaPageViews: async () => [],
}));
const { analyticsService } = await import('../src/lib/api/handlers/analytics.service');
const api = (status: string) => PATCH(new NextRequest(`http://localhost/bookings/${id}/status`, {
  method: 'PATCH', body: JSON.stringify({ status }),
}), { params: Promise.resolve({ id }) });
async function booking() {
  const [row] = await sql`SELECT * FROM bookings WHERE id = ${id}`;
  return row;
}
async function enqueueEmail(key: string) {
  await outbox.enqueueIntegrationEvent(db, { kind: 'email', subject: 'Fixture', to: email, html: key }, key);
}
const empty = { claimed: 0, sent: 0, failed: 0, dead: 0 };
let started = false;
try {
  const [state] = await sql`
    SELECT NOT EXISTS (SELECT FROM integration_outbox) AND NOT EXISTS (SELECT FROM "AboutMe")
      AND NOT EXISTS (SELECT FROM booking_settings) AS empty
  `;
  assert.ok(state.empty, 'Use a fresh database with empty booking settings, AboutMe and integration outbox.');
  started = true;
  await sql`INSERT INTO booking_settings(id, google_calendar_calendar_id, google_calendar_refresh_token, "updatedAt")
            VALUES (${id}, ${calendarId}, ${token}, now())`;
  await sql`INSERT INTO booking_slots(id, date, time, "updatedAt") VALUES (${id}, '2099-06-05', '13:00', now())`;
  await sql`INSERT INTO bookings(id, name, email, "slotId", "ipHash", "updatedAt")
            VALUES (${id}, 'Fixture', ${email}, ${id}, 'fixture', now())`;

  const fail = spyOn(outbox, 'enqueueIntegrationEvent').mockRejectedValueOnce(new Error('Fixture outbox failure'));
  assert.equal((await api('CONFIRMED')).status, 500);
  fail.mockRestore();
  assert.equal((await booking()).status, 'PENDING');
  assert.equal(insertIds.length, 0);
  const confirmations = await Promise.all([api('CONFIRMED'), api('CONFIRMED')]);
  for (const response of confirmations) {
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.calendarPending, true);
  }
  const [job] = await sql`SELECT id, payload FROM integration_outbox WHERE event_type = 'booking-calendar'`;
  assert.ok(!JSON.stringify(job.payload).includes(token));
  assert.equal(insertIds.length, 0);
  assert.deepEqual(await dispatchIntegrationOutbox(), { ...empty, claimed: 1, failed: 1 });
  assert.equal(delivered.length, 0);
  await sql`UPDATE integration_outbox SET next_attempt_at=now() WHERE id=${job.id}`;
  assert.deepEqual(await dispatchIntegrationOutbox(), { ...empty, claimed: 2, sent: 2 });
  assert.match(job.payload.eventId, /^[0-9a-f]{32}$/);
  assert.deepEqual(insertIds, [job.payload.eventId, job.payload.eventId]);
  assert.equal((await booking()).metadata.googleCalendarEventId, job.payload.eventId);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /meet\.example\.test/);

  const failCancellation = spyOn(outbox, 'enqueueIntegrationEvent').mockRejectedValueOnce(new Error('Fixture rollback'));
  assert.equal((await api('CANCELLED')).status, 500);
  failCancellation.mockRestore();
  assert.equal((await booking()).status, 'CONFIRMED');
  assert.equal(cancelled.length, 0);
  assert.equal((await api('CANCELLED')).status, 200);
  assert.deepEqual(await dispatchIntegrationOutbox(), { ...empty, claimed: 2, sent: 2 });
  assert.deepEqual(cancelled, [job.payload.eventId]);
  assert.equal((await booking()).metadata.googleCalendarEventId, undefined);

  assert.equal((await api('CONFIRMED')).status, 200);
  await sql`UPDATE bookings SET "slotId" = NULL WHERE id = ${id}`;
  assert.equal((await api('CANCELLED')).status, 200);
  assert.deepEqual(await dispatchIntegrationOutbox(), { ...empty, claimed: 2, sent: 2 });
  assert.equal(insertIds.length, 2, 'Superseded confirmation must not create a meeting');
  assert.deepEqual(notices[notices.length - 1], {
    name: 'Fixture', previousStatus: 'CONFIRMED', status: 'CANCELLED', date: null, time: null,
  });
  console.log('Booking rollback, concurrent confirmation, lost Google acknowledgement, cancellation and slotless notification passed.');

  // Another Admin route can change status without changing the Calendar metadata.
  await sql`UPDATE bookings SET "slotId" = ${id} WHERE id = ${id}`;
  assert.equal((await api('CONFIRMED')).status, 200);
  await bookingsService.updateStatus(id, { status: 'COMPLETED' });
  assert.deepEqual(await dispatchIntegrationOutbox(), { ...empty, claimed: 1, sent: 1 });
  assert.equal(insertIds.length, 2, 'A completed booking must never be confirmed later');
  assert.equal((await booking()).metadata.pendingCalendarEventId, undefined);

  assert.equal((await api('CONFIRMED')).status, 200);
  const pendingId = (await booking()).metadata.pendingCalendarEventId;
  await bookingsService.updateStatus(id, { status: 'CANCELLED' });
  assert.deepEqual(await dispatchIntegrationOutbox(), { ...empty, claimed: 2, sent: 2 });
  assert.equal(insertIds.length, 2);
  assert.equal(cancelled[cancelled.length - 1], pendingId);
  assert.equal((await booking()).metadata.pendingCalendarEventId, undefined);

  // A legacy event ID alone must never target whatever calendar is configured now.
  await sql`UPDATE bookings SET "slotId" = NULL, status = 'CONFIRMED', metadata = '{"googleCalendarEventId":"legacy"}'
            WHERE id = ${id}`;
  assert.equal((await api('CANCELLED')).status, 200);
  assert.deepEqual(await dispatchIntegrationOutbox(), { ...empty, claimed: 1, failed: 1 });
  assert.equal(cancelled.includes('legacy'), false);
  await sql`UPDATE integration_outbox SET next_attempt_at = now() + interval '1 day'
            WHERE payload->>'bookingId' = ${id} AND status = 'failed'`;
  console.log('Completed bookings skipped stale confirmations and unknown Calendar targets failed closed.');

  const missing = (await contentExportService.exportForRAG()).aboutMe;
  assert.equal(missing.sourceRevision, new Date(0).toISOString());
  const about = { fullName: 'Fixture', roles: [], bio: 'test', email, skills: [] };
  const saved = await Promise.all([aboutService.update(about), aboutService.update({ ...about, bio: 'new' })]);
  assert.equal(saved[0].id, saved[1].id);
  const events = await sql`SELECT id, payload FROM integration_outbox WHERE payload->>'type'='about'`;
  assert.equal(events.length, 2);
  const revisions = events.map(row => Date.parse(row.payload.sourceRevision));
  assert.equal(new Set(revisions).size, 2);
  assert.equal(Date.parse((await contentExportService.exportForRAG()).aboutMe.sourceRevision), Math.max(...revisions));
  await sql`UPDATE integration_outbox SET status='dead', attempts=8 WHERE id=${events[0].id}`;
  assert.equal(await retryDeadEvent(sql, events[0].id, 'email'), false);
  const results = await Promise.all([1, 2].map(() => retryDeadEvent(sql, events[0].id, 'rag')));
  assert.deepEqual(results.sort(), [false, true]);
  assert.deepEqual(await dispatchIntegrationOutbox(), { ...empty, claimed: 2, sent: 2 });
  assert.equal(await retryDeadEvent(sql, events[0].id, 'rag'), false);
  console.log('Stable About sentinel, concurrent edits and one explicit requeue passed.');

  const local = await analyticsService.getOverview();
  assert.equal(local.visitorMetric, 'sessions');
  gaReady = true;
  assert.equal((await analyticsService.getOverview()).visitorMetric, 'totalUsers');

  await enqueueEmail(`expired:${id}`);
  await sql`UPDATE integration_outbox SET status = 'processing', attempts = 8,
      lease_expires_at = now() - interval '1 second' WHERE idempotency_key = ${`expired:${id}`}`;
  assert.deepEqual(await dispatchIntegrationOutbox(), { ...empty, dead: 1 });
  for (const rejected of [false, true]) {
    const key = `stolen:${id}:${rejected}`;
    await enqueueEmail(key);
    emailEffect = async () => {
      await sql`UPDATE integration_outbox SET lease_token = 'replacement' WHERE idempotency_key = ${key}`;
      if (rejected) throw new Error('Delivery failed after lease was lost');
    };
    assert.deepEqual(await dispatchIntegrationOutbox(), { ...empty, claimed: 1 });
  }
  await enqueueEmail(`slow-first:${id}`);
  await enqueueEmail(`slow-second:${id}`);
  let elapsed = 0;
  const timer = spyOn(performance, 'now').mockImplementation(() => elapsed);
  emailEffect = async () => { elapsed += 45_000; };
  try {
    assert.deepEqual(await dispatchIntegrationOutbox(), { ...empty, claimed: 1, sent: 1 });
  } finally {
    timer.mockRestore();
  }
  assert.deepEqual(await dispatchIntegrationOutbox(), { ...empty, claimed: 1, sent: 1 });
  console.log('Analytics units, terminal lease expiry, stale success/failure metrics and admission deadline passed.');
} finally {
  if (started) {
    await sql`DELETE FROM integration_outbox WHERE payload->>'to' = ${email}
      OR payload->>'bookingId' = ${id} OR idempotency_key IN (
        SELECT o.idempotency_key FROM integration_outbox o JOIN "AboutMe" a ON
          o.idempotency_key LIKE 'about:' || a.id || ':%' WHERE a.email = ${email}
      )`;
    await sql`DELETE FROM bookings WHERE id = ${id}`;
    await sql`DELETE FROM booking_slots WHERE id = ${id}`;
    await sql`DELETE FROM booking_settings WHERE id = ${id}`;
    await sql`DELETE FROM "AboutMe" WHERE email = ${email}`;
  }
  await sql.end();
  await db.$client.end();
}
