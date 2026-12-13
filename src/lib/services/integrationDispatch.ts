import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { integrationOutbox } from '@/lib/db/schema';
import { dispatchRagIngest } from '@/lib/services/ragIngest';
import { emailService } from '@/lib/services/emailService';
import { processBookingCalendar } from '@/lib/services/bookingCalendar';
import type { IntegrationEvent } from '@/lib/services/integrationOutbox';
import { logger } from '@/lib/utils/logger';

const MAX_ATTEMPTS = 8;
// A single RAG request can take 45 seconds. Stop admitting work early enough
// for that last attempt to fit the one-minute dispatch interval.
const CLAIM_WINDOW_MS = 10_000;
const LEASE_MS = 120_000;

type ClaimedEvent = {
  id: string;
  eventType: string;
  idempotencyKey: string;
  payload: IntegrationEvent;
  attempts: number;
  leaseToken: string;
};

async function claimEvent() {
  const leaseToken = randomUUID();
  return db.transaction(async (tx) => {
    const expired = await tx.execute(sql`
      UPDATE integration_outbox
      SET status = 'dead',
          last_error = COALESCE(last_error, 'delivery lease expired after maximum attempts'),
          lease_token = NULL,
          lease_expires_at = NULL
      WHERE status = 'processing'
        AND lease_expires_at <= now()
        AND attempts >= ${MAX_ATTEMPTS}
    `);
    const rows = await tx.execute<ClaimedEvent>(sql`
      WITH candidates AS (
        SELECT id FROM integration_outbox
        WHERE (status IN ('pending', 'failed') AND next_attempt_at <= now())
          OR (status = 'processing' AND lease_expires_at <= now() AND attempts < ${MAX_ATTEMPTS})
        ORDER BY created_at
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE integration_outbox AS outbox
      SET status = 'processing', attempts = outbox.attempts + 1,
          lease_token = ${leaseToken},
          lease_expires_at = now() + (${LEASE_MS} * interval '1 millisecond')
      FROM candidates
      WHERE outbox.id = candidates.id
      RETURNING outbox.id, outbox.event_type AS "eventType",
        outbox.idempotency_key AS "idempotencyKey", outbox.payload,
        outbox.attempts, outbox.lease_token AS "leaseToken"
    `);
    return { event: rows[0], expired: expired.count };
  });
}

async function markSent(event: ClaimedEvent) {
  const [updated] = await db
    .update(integrationOutbox)
    .set({
      status: 'sent',
      lastError: null,
      sentAt: new Date().toISOString(),
      leaseToken: null,
      leaseExpiresAt: null,
    })
    .where(
      and(eq(integrationOutbox.id, event.id), eq(integrationOutbox.leaseToken, event.leaseToken))
    )
    .returning({ id: integrationOutbox.id });
  return Boolean(updated);
}

async function markFailed(event: ClaimedEvent, error: unknown) {
  const dead = event.attempts >= MAX_ATTEMPTS;
  const delaySeconds = Math.min(3600, 2 ** Math.min(event.attempts, 10));
  const message = error instanceof Error ? error.message : String(error);
  const [updated] = await db
    .update(integrationOutbox)
    .set({
      status: dead ? 'dead' : 'failed',
      nextAttemptAt: new Date(Date.now() + delaySeconds * 1000).toISOString(),
      lastError: message.slice(0, 2000),
      leaseToken: null,
      leaseExpiresAt: null,
    })
    .where(
      and(eq(integrationOutbox.id, event.id), eq(integrationOutbox.leaseToken, event.leaseToken))
    )
    .returning({ id: integrationOutbox.id });
  if (updated) return dead ? 'dead' : 'failed';
  return null;
}

async function sendEvent(event: ClaimedEvent): Promise<void> {
  if (event.payload.kind === 'booking-calendar') {
    return processBookingCalendar(event.payload);
  }
  if (event.payload.kind === 'email') {
    await emailService.sendQueuedEmail(event.payload);
    return;
  }
  const result = await dispatchRagIngest({
    type: event.payload.type,
    documentId: event.payload.documentId,
    sourceType: event.payload.sourceType,
    idempotencyKey: event.idempotencyKey,
    sourceRevision: event.payload.sourceRevision,
  });
  if (!result.ok) throw new Error(result.errorMessage || `RAG returned HTTP ${result.status}`);
}

export async function dispatchIntegrationOutbox() {
  const deadline = performance.now() + CLAIM_WINDOW_MS;
  const result = { claimed: 0, sent: 0, failed: 0, dead: 0 };
  while (result.claimed < 20 && performance.now() < deadline) {
    const { event, expired } = await claimEvent();
    result.dead += expired;
    if (!event) break;
    result.claimed += 1;
    try {
      await sendEvent(event);
    } catch (error) {
      const status = await markFailed(event, error);
      if (status) result[status] += 1;
      logger.warn('Integration outbox delivery failed', {
        operation: 'integrationOutbox.dispatch',
        eventId: event.id,
        eventType: event.eventType,
        attempt: event.attempts,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    // A lost acknowledgement must not be counted or reclassified as a send failure.
    if (await markSent(event)) result.sent += 1;
  }
  return result;
}
