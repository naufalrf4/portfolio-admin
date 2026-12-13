import { NextRequest } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { withAdminAuth } from '@/lib/api/middleware/auth';
import { contactsService } from '@/lib/api/handlers/contacts.service';
import { EMAIL_CONFIG } from '@/lib/email/config';
import { contactReplyTemplate } from '@/lib/email/templates';
import { db } from '@/lib/db';
import { contactForms, integrationOutbox } from '@/lib/db/schema';
import { enqueueIntegrationEvent } from '@/lib/services/integrationOutbox';
import {
  successResponse,
  notFoundResponse,
  errorResponse,
  validationErrorResponse,
  serverErrorResponse,
} from '@/lib/api/responses';
import { updateContactSchema } from '@/lib/validations/contact.schema';
import type { UpdateContactInput } from '@/lib/validations/contact.schema';

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function GET(req: NextRequest, context: RouteContext) {
  return withAdminAuth(async () => {
    try {
      const { id } = await context.params;
      const contact = await contactsService.getById(id);

      if (!contact) {
        return notFoundResponse('Contact');
      }

      if (!contact.read) {
        await contactsService.markAsRead(id);
      }

      return successResponse(contact);
    } catch {
      return serverErrorResponse();
    }
  })(req);
}

export async function PATCH(req: NextRequest, context: RouteContext) {
  return withAdminAuth(async () => {
    try {
      const { id } = await context.params;
      const body = await req.json();
      const validation = updateContactSchema.safeParse(body);

      if (!validation.success) {
        return validationErrorResponse(validation.error.format());
      }

      const requestedReplyKey = req.headers.get('idempotency-key');
      if (requestedReplyKey !== null && (!requestedReplyKey.trim() || requestedReplyKey.length > 200)) {
        return errorResponse('Invalid Idempotency-Key header', 400);
      }
      const isReply = Boolean(validation.data.replySubject && validation.data.replyMessage);
      if (isReply && !requestedReplyKey?.trim()) {
        return errorResponse('Idempotency-Key is required for contact replies', 400);
      }
      const replyKey = requestedReplyKey?.trim() ?? crypto.randomUUID();

      const exists = await contactsService.getById(id);
      if (!exists) {
        return notFoundResponse('Contact');
      }

      let nextMetadata: Record<string, unknown> =
        exists.metadata && typeof exists.metadata === 'object'
          ? { ...(exists.metadata as Record<string, unknown>) }
          : {};

      if (validation.data.replySubject && validation.data.replyMessage) {
        nextMetadata = {
          ...nextMetadata,
          reply: {
            subject: validation.data.replySubject,
            message: validation.data.replyMessage,
            repliedAt: new Date().toISOString(),
          },
        };
      }

      const updatePayload: UpdateContactInput = {
        read: validation.data.read,
        replied: validation.data.replied,
        metadata: validation.data.metadata ?? undefined,
        replySubject: validation.data.replySubject,
        replyMessage: validation.data.replyMessage,
      };

      if (validation.data.replySubject && validation.data.replyMessage) {
        updatePayload.replied = true;
        updatePayload.metadata = nextMetadata;
      }

      const contact =
        validation.data.replySubject && validation.data.replyMessage
          ? await db.transaction(async (tx) => {
              const reply = {
                name: exists.name,
                replySubject: validation.data.replySubject!,
                replyMessage: validation.data.replyMessage!,
                originalMessage: exists.message,
                dashboardLink: EMAIL_CONFIG.publicSiteUrl,
              };
              const key = `contact-reply:${id}:${replyKey}`;
              const event = {
                kind: 'email' as const,
                to: exists.email,
                subject: reply.replySubject,
                html: contactReplyTemplate(reply),
              };
              const inserted = await enqueueIntegrationEvent(tx, event, key);
              if (!inserted) {
                const [match] = await tx
                  .select({ id: integrationOutbox.id })
                  .from(integrationOutbox)
                  .where(and(eq(integrationOutbox.idempotencyKey, key), eq(integrationOutbox.payload, event)));
                if (!match) return null;
                // The original request may have committed while this retry waited for the key.
                const [current] = await tx.select().from(contactForms).where(eq(contactForms.id, id));
                if (!current) throw new Error('Contact not found');
                return current;
              }
              const [updated] = await tx
                .update(contactForms)
                .set({ ...updatePayload, updatedAt: new Date().toISOString() })
                .where(eq(contactForms.id, id))
                .returning();
              if (!updated) throw new Error('Contact not found');
              return updated;
            })
          : await contactsService.update(id, updatePayload);
      if (isReply && !contact) {
        return errorResponse('Idempotency-Key already used for a different reply', 409);
      }
      return successResponse(contact, 'Contact updated successfully');
    } catch {
      return serverErrorResponse();
    }
  })(req);
}

export async function DELETE(req: NextRequest, context: RouteContext) {
  return withAdminAuth(async () => {
    try {
      const { id } = await context.params;
      const exists = await contactsService.getById(id);
      if (!exists) {
        return notFoundResponse('Contact');
      }

      await contactsService.delete(id);
      return successResponse(null, 'Contact deleted successfully');
    } catch {
      return serverErrorResponse();
    }
  })(req);
}
