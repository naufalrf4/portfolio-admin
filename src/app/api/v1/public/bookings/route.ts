import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@/lib/db';
import { bookings, bookingSlots, bookingSettings } from '@/lib/db/schema';
import { and, eq } from 'drizzle-orm';
import {
  successResponse,
  validationErrorResponse,
  serverErrorResponse,
  errorResponse,
  notFoundResponse,
} from '@/lib/api/responses';
import {
  RAG_SERVICE_TOKEN_HEADER,
  isRagServiceTokenValid,
  validateTurnstileToken,
} from '@/lib/services/turnstile';
import { EMAIL_CONFIG } from '@/lib/email/config';
import {
  bookingConfirmationTemplate,
  adminBookingNotificationTemplate,
} from '@/lib/email/templates';
import { enqueueIntegrationEvent } from '@/lib/services/integrationOutbox';
import { createId } from '@paralleldrive/cuid2';
import { getSubmissionContext } from '@/lib/api/submission-context';
import { checkRateLimit, getRateLimitHeaders } from '@/lib/services/rate-limiter';
import { notificationService } from '@/lib/services/notificationService';
import { formatJakartaDateKeyLabel, jakartaWallClockToInstant } from '@/lib/utils/date';
import { logger } from '@/lib/utils/logger';

const publicBookingSchema = z.object({
  slotId: z.string().min(1),
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(255),
  phone: z.string().trim().max(20).optional(),
  notes: z.string().trim().max(1000).optional(),
  turnstileToken: z.string().optional(),
  timezone: z.string().max(100).optional(),
});

const RATE_LIMIT_CONFIG = {
  maxRequests: 3,
  windowMs: 5 * 60 * 1000,
};

export async function POST(request: NextRequest) {
  try {
    const submissionContext = getSubmissionContext(request);
    const rateLimitResult = checkRateLimit(
      `bookings:${submissionContext.ipHash}`,
      RATE_LIMIT_CONFIG
    );
    const rateLimitHeaders = getRateLimitHeaders(rateLimitResult);

    if (!rateLimitResult.allowed) {
      const response = NextResponse.json(
        {
          success: false,
          error: {
            message: 'Too many requests. Please try again later.',
            code: 'RATE_LIMITED',
          },
        },
        { status: 429 }
      );

      Object.entries(rateLimitHeaders).forEach(([key, value]) => {
        response.headers.set(key, value);
      });

      return response;
    }

    const body = await request.json();

    const parsed = publicBookingSchema.safeParse(body);

    if (!parsed.success) {
      return validationErrorResponse(parsed.error.flatten().fieldErrors);
    }

    const serviceTokenHeader = request.headers.get(RAG_SERVICE_TOKEN_HEADER);
    const bypassTurnstile = isRagServiceTokenValid(serviceTokenHeader);

    const turnstileValidation = bypassTurnstile
      ? { success: true as const }
      : await validateTurnstileToken({
          token: parsed.data.turnstileToken,
          expectedAction: 'booking',
          remoteIp: submissionContext.ipAddress ?? undefined,
        });
    if (!turnstileValidation.success) {
      const response = errorResponse(
        turnstileValidation.message ?? 'CAPTCHA verification failed. Please try again.',
        turnstileValidation.status ?? 400,
        turnstileValidation.code ?? 'TURNSTILE_VERIFICATION_FAILED'
      );

      Object.entries(rateLimitHeaders).forEach(([key, value]) => {
        response.headers.set(key, value);
      });

      return response;
    }

    const { slotId, name, email, phone, notes, timezone } = parsed.data;

    const slotResult = await db.query.bookingSlots.findFirst({
      where: eq(bookingSlots.id, slotId),
      with: { booking: true },
    });

    if (!slotResult) {
      return notFoundResponse('Booking slot');
    }

    if (slotResult.status !== 'AVAILABLE') {
      return errorResponse('This time slot is no longer available', 409);
    }

    if (slotResult.booking) {
      return errorResponse('This time slot is already booked', 409);
    }

    const slotStartInstant = jakartaWallClockToInstant(slotResult.date, slotResult.time);

    if (slotStartInstant.getTime() < Date.now()) {
      return errorResponse('Cannot book a slot in the past', 400);
    }

    const nowStr = new Date().toISOString();
    let settings: typeof bookingSettings.$inferSelect | undefined;
    try {
      [settings] = await db.select().from(bookingSettings).limit(1);
    } catch (error) {
      const cause = error instanceof Error && 'cause' in error && error.cause instanceof Error
        ? error.cause : error;
      logger.warn('Booking settings lookup failed. Skipping admin email.', {
        operation: 'bookings.settings',
        error: cause instanceof Error ? cause.message.split('\n')[0].slice(0, 300) : 'Unknown settings error',
      });
    }
    const dateFormatted = formatJakartaDateKeyLabel(slotResult.date);
    const booking = await db.transaction(async (tx) => {
      const [claimedSlot] = await tx
        .update(bookingSlots)
        .set({ status: 'BOOKED', updatedAt: nowStr })
        .where(and(eq(bookingSlots.id, slotId), eq(bookingSlots.status, 'AVAILABLE')))
        .returning({ id: bookingSlots.id });

      if (!claimedSlot) {
        throw new Error('BOOKING_SLOT_ALREADY_CLAIMED');
      }

      const [created] = await tx
        .insert(bookings)
        .values({
          id: createId(),
          name,
          email,
          phone: phone || null,
          notes: notes || null,
          ipHash: submissionContext.ipHash,
          ipAddress: submissionContext.ipAddress,
          countryCode: submissionContext.countryCode,
          country: submissionContext.country,
          city: submissionContext.city,
          region: submissionContext.region,
          metadata: {
            ...submissionContext.metadata,
            timezone: timezone || submissionContext.metadata.timezone,
          },
          status: 'PENDING',
          slotId,
          createdAt: nowStr,
          updatedAt: nowStr,
        })
        .returning();

      await enqueueIntegrationEvent(
        tx,
        {
          kind: 'email',
          to: created.email,
          subject: 'Booking request received',
          html: bookingConfirmationTemplate({
            bookingId: created.id,
            name: created.name,
            date: dateFormatted,
            time: slotResult.time,
            duration: slotResult.duration,
          }),
        },
        `booking-confirmation:${created.id}`
      );

      if (settings?.notificationEmail) {
        await enqueueIntegrationEvent(
          tx,
          {
            kind: 'email',
            to: settings.notificationEmail,
            subject: `New booking request: ${created.name}`,
            html: adminBookingNotificationTemplate({
              booking: {
                id: created.id,
                name: created.name,
                email: created.email,
                phone: created.phone,
                date: dateFormatted,
                time: slotResult.time,
                notes: created.notes,
              },
              dashboardLink: `${EMAIL_CONFIG.adminDashboardUrl}/bookings?bookingId=${created.id}`,
              acceptLink: `${EMAIL_CONFIG.adminDashboardUrl}/bookings?bookingId=${created.id}&action=confirm`,
              rejectLink: `${EMAIL_CONFIG.adminDashboardUrl}/bookings?bookingId=${created.id}&action=cancel`,
            }),
          },
          `booking-admin-notification:${created.id}`
        );
      }

      return created;
    });

    const responseData = {
      id: booking.id,
      name: booking.name,
      email: booking.email,
      phone: booking.phone,
      notes: booking.notes,
      status: booking.status,
      date: slotResult.date,
      time: slotResult.time,
      duration: slotResult.duration,
      createdAt: booking.createdAt,
    };

    void notificationService.enqueue('booking.created', {
      name: booking.name,
      email: booking.email,
      date: slotResult.date,
      time: slotResult.time,
      notes: booking.notes,
    });

    const response = successResponse(responseData, 'Booking confirmed');

    Object.entries(rateLimitHeaders).forEach(([key, value]) => {
      response.headers.set(key, value);
    });

    return response;
  } catch (error) {
    if (error instanceof SyntaxError) {
      return errorResponse('Invalid JSON body', 400);
    }
    if (error instanceof Error && error.message === 'BOOKING_SLOT_ALREADY_CLAIMED') {
      return errorResponse('This time slot is no longer available', 409);
    }
    return serverErrorResponse();
  }
}
