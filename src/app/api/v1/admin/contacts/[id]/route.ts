import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { withAdminAuth } from '@/lib/api/middleware/auth';
import { contactsService } from '@/lib/api/handlers/contacts.service';
import { EMAIL_CONFIG } from '@/lib/email/config';
import { contactReplyTemplate } from '@/lib/email/templates';
import { db } from '@/lib/db';
import { contactForms } from '@/lib/db/schema';
import { enqueueIntegrationEvent } from '@/lib/services/integrationOutbox';
import {
  successResponse,
  notFoundResponse,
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
              await enqueueIntegrationEvent(
                tx,
                {
                  kind: 'email',
                  to: exists.email,
                  subject: reply.replySubject,
                  html: contactReplyTemplate(reply),
                },
                `contact-reply:${id}:${await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${reply.replySubject}\n${reply.replyMessage}`)).then((hash) => Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join(''))}`
              );
              const [updated] = await tx
                .update(contactForms)
                .set({ ...updatePayload, updatedAt: new Date().toISOString() })
                .where(eq(contactForms.id, id))
                .returning();
              if (!updated) throw new Error('Contact not found');
              return updated;
            })
          : await contactsService.update(id, updatePayload);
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
