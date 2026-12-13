import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { integrationOutbox } from '@/lib/db/schema';
import { dispatchRagIngest } from '@/lib/services/ragIngest';
import { emailService } from '@/lib/services/emailService';
import { logger } from '@/lib/utils/logger';

const MAX_ATTEMPTS = 8;
const CLAIM_LIMIT = 1;
const LEASE_MS = 120_000;

export type IntegrationEvent =
  | { kind: 'email'; to: string; subject: string; html: string }
  | {
      kind: 'rag';
      type: 'knowledge' | 'project' | 'blog' | 'about' | 'all' | 'delete';
      documentId?: string;
      sourceType?: string;
      sourceRevision?: string | undefined;
    };

export type IntegrationTransaction = Pick<typeof db, 'insert'>;

export async function enqueueIntegrationEvent(
  tx: IntegrationTransaction,
  event: IntegrationEvent,
  idempotencyKey: string
): Promise<boolean> {
  const [inserted] = await tx
    .insert(integrationOutbox)
    .values({
      id: randomUUID(),
      eventType: event.kind,
      idempotencyKey,
      payload: event,
    })
    .onConflictDoNothing({ target: integrationOutbox.idempotencyKey })
    .returning({ id: integrationOutbox.id });
  return Boolean(inserted);
}

type ClaimedEvent = {
  id: string;
  eventType: string;
  idempotencyKey: string;
  payload: IntegrationEvent;
  attempts: number;
  leaseToken: string;
};

async function claimEvents(): Promise<ClaimedEvent[]> {
  const leaseToken = randomUUID();
  return db.transaction(async (tx) => {
    await tx.execute(sql`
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
        LIMIT ${CLAIM_LIMIT}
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
    return rows as unknown as ClaimedEvent[];
  });
}

async function markSent(event: ClaimedEvent): Promise<void> {
  await db
    .update(integrationOutbox)
    .set({
      status: 'sent',
      sentAt: new Date().toISOString(),
      leaseToken: null,
      leaseExpiresAt: null,
    })
    .where(
      and(eq(integrationOutbox.id, event.id), eq(integrationOutbox.leaseToken, event.leaseToken))
    );
}

async function markFailed(event: ClaimedEvent, error: unknown): Promise<boolean> {
  const dead = event.attempts >= MAX_ATTEMPTS;
  const delaySeconds = Math.min(3600, 2 ** Math.min(event.attempts, 10));
  const message = error instanceof Error ? error.message : String(error);
  await db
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
    );
  return dead;
}

async function sendEvent(event: ClaimedEvent): Promise<void> {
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
  const claimed: ClaimedEvent[] = [];
  let sent = 0;
  let failed = 0;
  let dead = 0;
  for (let index = 0; index < 20; index += 1) {
    const next = await claimEvents();
    if (next.length === 0) break;
    const event = next[0]!;
    claimed.push(event);
    try {
      await sendEvent(event);
      await markSent(event);
      sent += 1;
    } catch (error) {
      if (await markFailed(event, error)) dead += 1;
      else failed += 1;
      logger.warn('Integration outbox delivery failed', {
        operation: 'integrationOutbox.dispatch',
        eventId: event.id,
        eventType: event.eventType,
        attempt: event.attempts,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { claimed: claimed.length, sent, failed, dead };
}
