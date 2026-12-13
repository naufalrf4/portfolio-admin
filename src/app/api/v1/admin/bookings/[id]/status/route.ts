import { NextRequest } from 'next/server';
import { z } from 'zod';
import { db } from '@/lib/db';
import { eq } from 'drizzle-orm';
import { bookings } from '@/lib/db/schema';
import {
  successResponse,
  validationErrorResponse,
  errorResponse,
  serverErrorResponse,
} from '@/lib/api/responses';
import { withAdminAuth } from '@/lib/api/middleware/auth';
import { bookingConfirmedTemplate, bookingRejectedTemplate } from '@/lib/email/templates';
import { enqueueIntegrationEvent } from '@/lib/services/integrationOutbox';
import {
  googleCalendarService,
  GoogleCalendarAuthError,
} from '@/lib/services/googleCalendarService';
import { bookingSettingsService } from '@/lib/api/handlers/booking-settings.service';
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

type BookingStatusUpdate = Partial<
  Pick<typeof bookings.$inferInsert, 'status' | 'updatedAt' | 'metadata'>
>;

function readBookingMetadata(metadata: unknown) {
  return metadata && typeof metadata === 'object' ? metadata : {};
}

export async function PUT(request: NextRequest, context: RouteContext) {
  return withAdminAuth(async () => {
    try {
      const { id } = await context.params;
      const body = await request.json();
      const parsed = updateBookingStatusSchema.safeParse(body);

      if (!parsed.success) {
        return validationErrorResponse(parsed.error.flatten().fieldErrors);
      }

      const bookingResult = await db.query.bookings.findFirst({
        where: eq(bookings.id, id),
        with: { bookingSlot: true },
      });

      if (!bookingResult) {
        return errorResponse('Booking not found', 404);
      }

      const slot = bookingResult.bookingSlot;
      if (!canApplyBookingStatus(parsed.data.status, Boolean(slot))) {
        return errorResponse('Booking has no available slot', 409, 'BOOKING_SLOT_MISSING');
      }

      const now = new Date().toISOString();
      const metadata = readBookingMetadata(bookingResult.metadata);
      const bookingSettings = await bookingSettingsService.getInternal();
      let calendarEvent: Awaited<ReturnType<typeof googleCalendarService.createBookingEvent>> =
        null;

      if (parsed.data.status === 'CONFIRMED' && slot) {
        calendarEvent = await googleCalendarService.createBookingEvent({
          booking: bookingResult,
          slot,
          message: parsed.data.message,
          settings: bookingSettings,
        });
      }

      if (parsed.data.status === 'CANCELLED' && 'googleCalendarEventId' in metadata) {
        const eventId = metadata.googleCalendarEventId;
        if (typeof eventId === 'string' && eventId) {
          await googleCalendarService.cancelBookingEvent(eventId, bookingSettings);
        }
      }

      const nextMetadata = {
        ...metadata,
        ...(calendarEvent
          ? {
              googleCalendarEventId: calendarEvent.eventId,
              googleCalendarUrl: calendarEvent.calendarUrl,
              googleMeetUrl: calendarEvent.meetUrl,
            }
          : {}),
      };

      const updateData: BookingStatusUpdate = {
        status: parsed.data.status,
        updatedAt: now,
        metadata: nextMetadata,
      };
      const dateFormatted = slot ? formatJakartaDateKeyLabel(slot.date) : '';
      const updated = await db.transaction(async (tx) => {
        const [saved] = await tx
          .update(bookings)
          .set(updateData)
          .where(eq(bookings.id, id))
          .returning();
        if (parsed.data.status === 'CONFIRMED' && slot) {
          const email = {
            bookingId: saved.id,
            name: saved.name,
            date: dateFormatted,
            time: slot.time,
            duration: slot.duration,
            message: parsed.data.message || 'Your booking has been confirmed!',
            calendarUrl: calendarEvent?.calendarUrl ?? null,
            meetUrl: calendarEvent?.meetUrl ?? null,
            status: 'confirmed',
          } as const;
          await enqueueIntegrationEvent(
            tx,
            {
              kind: 'email',
              to: saved.email,
              subject: 'Booking confirmed',
              html: bookingConfirmedTemplate(email),
            },
            `booking-status:${saved.id}:${saved.updatedAt}`
          );
        } else if (parsed.data.status === 'CANCELLED' && slot) {
          const email = {
            bookingId: saved.id,
            name: saved.name,
            date: dateFormatted,
            time: slot.time,
            duration: slot.duration,
            message: parsed.data.message || 'Your booking could not be confirmed at this time.',
            status: 'rejected',
          } as const;
          await enqueueIntegrationEvent(
            tx,
            {
              kind: 'email',
              to: saved.email,
              subject: 'Booking update',
              html: bookingRejectedTemplate(email),
            },
            `booking-status:${saved.id}:${saved.updatedAt}`
          );
        }
        return saved;
      });

      void notificationService.enqueue('booking.status_changed', {
        name: updated.name,
        previousStatus: bookingResult.status,
        status: updated.status,
        date: slot?.date ?? null,
        time: slot?.time ?? null,
      });

      return successResponse(
        {
          id: updated.id,
          status: updated.status,
          date: dateFormatted,
          time: slot?.time ?? '',
          googleCalendarUrl: calendarEvent?.calendarUrl ?? null,
          googleMeetUrl: calendarEvent?.meetUrl ?? null,
        },
        `Booking ${parsed.data.status.toLowerCase()}`
      );
    } catch (error) {
      if (error instanceof SyntaxError) {
        return errorResponse('Invalid JSON body', 400);
      }
      if (error instanceof GoogleCalendarAuthError) {
        return errorResponse(
          'Google Calendar authorization has been revoked. Please reconnect in booking settings.',
          409,
          'GOOGLE_CALENDAR_REAUTH_REQUIRED'
        );
      }
      return serverErrorResponse();
    }
  })(request);
}

export const PATCH = PUT;
