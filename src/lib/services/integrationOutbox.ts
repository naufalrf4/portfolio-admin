import { randomUUID } from 'node:crypto';
import { db } from '@/lib/db';
import { integrationOutbox } from '@/lib/db/schema';

export type BookingCalendarEvent = {
  kind: 'booking-calendar';
  bookingId: string;
  eventId: string;
  calendarId: string;
} & (
  | { action: 'confirm'; slot: { date: string; time: string; duration: number }; message: string }
  | { action: 'cancel' }
);

export type IntegrationEvent =
  | BookingCalendarEvent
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
