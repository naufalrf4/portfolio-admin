import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { bookings, bookingSettings } from '@/lib/db/schema';
import { bookingConfirmedTemplate } from '@/lib/email/templates';
import { formatJakartaDateKeyLabel } from '@/lib/utils/date';
import { googleCalendarService, type BookingCalendarEventResult } from './googleCalendarService';
import { enqueueIntegrationEvent, type BookingCalendarEvent, type IntegrationTransaction } from './integrationOutbox';

type Confirmation = Pick<Extract<BookingCalendarEvent, { action: 'confirm' }>, 'slot' | 'message'>;

export function bookingMetadata(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
}

export async function queueBookingConfirmation(
  tx: IntegrationTransaction,
  booking: Pick<typeof bookings.$inferSelect, 'id' | 'name' | 'email'>,
  { slot, message }: Confirmation,
  key: string,
  calendar?: BookingCalendarEventResult
) {
  await enqueueIntegrationEvent(tx, {
    kind: 'email',
    to: booking.email,
    subject: 'Booking confirmed',
    html: bookingConfirmedTemplate({
      bookingId: booking.id,
      name: booking.name,
      date: formatJakartaDateKeyLabel(slot.date),
      time: slot.time,
      duration: slot.duration,
      message,
      calendarUrl: calendar?.calendarUrl ?? null,
      meetUrl: calendar?.meetUrl ?? null,
      status: 'confirmed',
    }),
  }, key);
}

export async function processBookingCalendar(job: BookingCalendarEvent) {
  // Serialize with cancellation, including a retry after Google accepted an
  // insert but the metadata transaction failed. The API call has a timeout.
  await db.transaction(async (tx) => {
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, job.bookingId)).for('update');
    const metadata = bookingMetadata(booking?.metadata);
    if (job.action === 'confirm') {
      if (!booking || metadata.pendingCalendarEventId !== job.eventId) return;
      if (booking.status !== 'CONFIRMED') {
        // An alternate status writer may leave the pending marker in place.
        // A previous Google request may already have succeeded before timeout.
        if (booking.status === 'CANCELLED') {
          await enqueueIntegrationEvent(tx, {
            kind: 'booking-calendar', action: 'cancel', bookingId: job.bookingId,
            calendarId: job.calendarId, eventId: job.eventId,
          }, `booking-cancelled:${job.eventId}`);
        }
        delete metadata.pendingCalendarEventId;
        await tx.update(bookings).set({ metadata }).where(eq(bookings.id, booking.id));
        return;
      }
    }
    const [settings] = await tx.select().from(bookingSettings).limit(1);
    if (!job.calendarId?.trim() || settings?.googleCalendarCalendarId !== job.calendarId) {
      throw new Error('Review the booking Calendar target before retrying this event.');
    }
    if (job.action === 'cancel') {
      await googleCalendarService.cancelBookingEvent(job.eventId, settings);
      return;
    }
    const created = await googleCalendarService.createBookingEvent({
      eventId: job.eventId,
      booking,
      slot: job.slot,
      message: job.message,
      settings,
    });
    if (!created) throw new Error('Reconnect Google Calendar before retrying this event.');
    delete metadata.pendingCalendarEventId;
    await tx.update(bookings).set({
      metadata: {
        ...metadata,
        googleCalendarEventId: created.eventId,
        googleCalendarUrl: created.calendarUrl,
        googleMeetUrl: created.meetUrl,
      },
      updatedAt: new Date().toISOString(),
    }).where(eq(bookings.id, booking.id));
    await queueBookingConfirmation(tx, booking, job, `booking-confirmed:${job.eventId}`, created);
  });
}
