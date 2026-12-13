import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { z } from 'zod';
import { db } from '@/lib/db';
import { eq } from 'drizzle-orm';
import { bookings, bookingSettings, bookingSlots } from '@/lib/db/schema';
import {
  successResponse,
  validationErrorResponse,
  errorResponse,
  serverErrorResponse,
} from '@/lib/api/responses';
import { withAdminAuth } from '@/lib/api/middleware/auth';
import { bookingRejectedTemplate } from '@/lib/email/templates';
import { enqueueIntegrationEvent } from '@/lib/services/integrationOutbox';
import { bookingMetadata, queueBookingConfirmation } from '@/lib/services/bookingCalendar';
import { notificationService } from '@/lib/services/notificationService';
import { formatJakartaDateKeyLabel } from '@/lib/utils/date';
import { canApplyBookingStatus } from '@/lib/api/handlers/booking-status-policy';

const updateBookingStatusSchema = z.object({
  status: z.enum(['CONFIRMED', 'CANCELLED', 'COMPLETED']),
  message: z.string().optional(),
});

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function PUT(request: NextRequest, context: RouteContext) {
  return withAdminAuth(async () => {
    try {
      const { id } = await context.params;
      const parsed = updateBookingStatusSchema.safeParse(await request.json());
      if (!parsed.success) {
        return validationErrorResponse(parsed.error.flatten().fieldErrors);
      }

      const { status, message } = parsed.data;
      const result = await db.transaction(async (tx) => {
        const [booking] = await tx.select().from(bookings).where(eq(bookings.id, id)).for('update');
        if (!booking) return { error: errorResponse('Booking not found', 404) };
        const slot = booking.slotId
          ? await tx.query.bookingSlots.findFirst({ where: eq(bookingSlots.id, booking.slotId) })
          : undefined;
        if (!canApplyBookingStatus(status, Boolean(slot))) {
          return { error: errorResponse('Booking has no available slot', 409, 'BOOKING_SLOT_MISSING') };
        }

        const metadata = bookingMetadata(booking.metadata);
        const date = slot ? formatJakartaDateKeyLabel(slot.date) : '';
        const snapshot = { booking, slot, date, metadata };
        if (booking.status === status) return snapshot;

        const actionId = randomUUID();
        const key = `booking-status:${id}:${actionId}`;
        if (status === 'CONFIRMED' && slot) {
          const [settings] = await tx.select({
            calendarId: bookingSettings.googleCalendarCalendarId,
            token: bookingSettings.googleCalendarRefreshToken,
          }).from(bookingSettings).limit(1);
          const confirmation = {
            slot: { date: slot.date, time: slot.time, duration: slot.duration },
            message: message || 'Your booking has been confirmed!',
          };
          if (settings?.calendarId && settings.token && !metadata.googleCalendarEventId) {
            const eventId = actionId.replace(/-/g, '');
            metadata.pendingCalendarEventId = eventId;
            metadata.googleCalendarId = settings.calendarId;
            await enqueueIntegrationEvent(tx, {
              kind: 'booking-calendar', action: 'confirm', bookingId: id,
              eventId, calendarId: settings.calendarId, ...confirmation,
            }, key);
          } else {
            await queueBookingConfirmation(tx, booking, confirmation, key);
          }
        } else if (status === 'CANCELLED') {
          const eventId = metadata.googleCalendarEventId ?? metadata.pendingCalendarEventId;
          if (typeof eventId === 'string' && eventId) {
            await enqueueIntegrationEvent(tx, {
              kind: 'booking-calendar', action: 'cancel', bookingId: id, eventId,
              calendarId: typeof metadata.googleCalendarId === 'string' ? metadata.googleCalendarId : '',
            }, `${key}:cancel`);
          }
          delete metadata.pendingCalendarEventId;
          delete metadata.googleCalendarId;
          delete metadata.googleCalendarEventId;
          delete metadata.googleCalendarUrl;
          delete metadata.googleMeetUrl;
          if (slot) {
            await enqueueIntegrationEvent(tx, {
              kind: 'email',
              to: booking.email,
              subject: 'Booking update',
              html: bookingRejectedTemplate({
                bookingId: id, name: booking.name, date, time: slot.time, duration: slot.duration,
                message: message || 'Your booking could not be confirmed at this time.',
                status: 'rejected',
              }),
            }, key);
          }
        }
        await tx.update(bookings).set({ status, metadata, updatedAt: new Date().toISOString() })
          .where(eq(bookings.id, id));
        return snapshot;
      });

      if ('error' in result) return result.error;
      const { booking, slot, date, metadata } = result;
      if (booking.status !== status) {
        void notificationService.enqueue('booking.status_changed', {
          name: booking.name,
          previousStatus: booking.status,
          status,
          date: slot?.date ?? null,
          time: slot?.time ?? null,
        });
      }
      return successResponse(
        {
          id, status, date, time: slot?.time ?? '',
          googleCalendarUrl: metadata.googleCalendarUrl ?? null,
          googleMeetUrl: metadata.googleMeetUrl ?? null,
          calendarPending: Boolean(metadata.pendingCalendarEventId),
        },
        `Booking ${status.toLowerCase()}`
      );
    } catch (error) {
      if (error instanceof SyntaxError) {
        return errorResponse('Invalid JSON body', 400);
      }
      return serverErrorResponse();
    }
  })(request);
}

export const PATCH = PUT;
