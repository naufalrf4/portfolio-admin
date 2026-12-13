import { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import {
  successResponse,
  serverErrorResponse,
  validationErrorResponse,
  errorResponse,
} from '@/lib/api/responses';
import { db } from '@/lib/db';
import { contactForms, contactSettings } from '@/lib/db/schema';
import { z } from 'zod';
import { EMAIL_CONFIG } from '@/lib/email/config';
import {
  contactConfirmationTemplate,
  adminContactNotificationTemplate,
} from '@/lib/email/templates';
import { enqueueIntegrationEvent } from '@/lib/services/integrationOutbox';
import { checkRateLimit, getRateLimitHeaders } from '@/lib/services/rate-limiter';
import { validateTurnstileToken } from '@/lib/services/turnstile';
import { createId } from '@paralleldrive/cuid2';
import { getSubmissionContext } from '@/lib/api/submission-context';
import { notificationService } from '@/lib/services/notificationService';
import { logger } from '@/lib/utils/logger';

const createContactSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100),
  email: z.string().trim().email('Invalid email').max(255),
  subject: z.string().trim().max(200).optional(),
  message: z.string().trim().min(1, 'Message is required').max(5000),
  turnstileToken: z.string().max(2048).optional(),
});

const RATE_LIMIT_CONFIG = {
  maxRequests: 3,
  windowMs: 5 * 60 * 1000,
};

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const parsed = createContactSchema.safeParse(body);

    if (!parsed.success) {
      return validationErrorResponse(parsed.error.flatten().fieldErrors);
    }

    const submissionContext = getSubmissionContext(request);
    const rateLimitResult = checkRateLimit(
      `contact:${submissionContext.ipHash}`,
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

    const turnstileValidation = await validateTurnstileToken({
      token: parsed.data.turnstileToken,
      expectedAction: 'contact',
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

    const now = new Date().toISOString();
    let settings: typeof contactSettings.$inferSelect | undefined;
    try {
      [settings] = await db.select().from(contactSettings).limit(1);
    } catch (error) {
      const cause = error instanceof Error && 'cause' in error && error.cause instanceof Error
        ? error.cause : error;
      logger.warn('Contact settings lookup failed. Skipping admin email.', {
        operation: 'contact.settings',
        error: cause instanceof Error ? cause.message.split('\n')[0].slice(0, 300) : 'Unknown settings error',
      });
    }
    const receivedAt = new Date().toLocaleString('en-US', {
      dateStyle: 'full',
      timeStyle: 'short',
      timeZone: 'Asia/Jakarta',
    });
    const contact = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(contactForms)
        .values({
          id: createId(),
          name: parsed.data.name,
          email: parsed.data.email,
          subject: parsed.data.subject || null,
          message: parsed.data.message,
          ipHash: submissionContext.ipHash,
          ipAddress: submissionContext.ipAddress,
          countryCode: submissionContext.countryCode,
          country: submissionContext.country,
          city: submissionContext.city,
          region: submissionContext.region,
          metadata: submissionContext.metadata,
          read: false,
          replied: false,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      await enqueueIntegrationEvent(
        tx,
        {
          kind: 'email',
          to: created.email,
          subject: 'Message received',
          html: contactConfirmationTemplate({
            name: parsed.data.name,
            subject: parsed.data.subject,
            messageId: created.id,
            receivedAt,
          }),
        },
        `contact-confirmation:${created.id}`
      );
      if (settings?.notificationEmail) {
        await enqueueIntegrationEvent(
          tx,
          {
            kind: 'email',
            to: settings.notificationEmail,
            subject: `New contact message: ${parsed.data.subject || parsed.data.name}`,
            html: adminContactNotificationTemplate({
              contact: {
                id: created.id,
                name: parsed.data.name,
                email: parsed.data.email,
                subject: parsed.data.subject,
                message: parsed.data.message,
                country: submissionContext.country,
                city: submissionContext.city,
              },
              dashboardLink: `${EMAIL_CONFIG.adminDashboardUrl}/contacts/${created.id}`,
              replyLink: `${EMAIL_CONFIG.adminDashboardUrl}/contacts/${created.id}`,
              receivedAt,
            }),
          },
          `contact-admin-notification:${created.id}`
        );
      }
      return created;
    });

    void notificationService.enqueue('contact.created', {
      name: contact.name,
      email: contact.email,
      subject: contact.subject,
      message: contact.message,
      createdAt: contact.createdAt,
    });

    const response = successResponse(
      {
        id: contact.id,
        name: contact.name,
        email: contact.email,
        subject: contact.subject,
        message: contact.message,
        createdAt: contact.createdAt,
      },
      'Message sent successfully'
    );

    Object.entries(rateLimitHeaders).forEach(([key, value]) => {
      response.headers.set(key, value);
    });

    return response;
  } catch (error) {
    if (error instanceof SyntaxError) {
      return errorResponse('Invalid JSON body', 400);
    }
    return serverErrorResponse();
  }
}
