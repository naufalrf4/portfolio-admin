import { NextRequest } from 'next/server';
import { withAdminAuthContext } from '@/lib/api/middleware/auth';
import { knowledgeDocsService } from '@/lib/api/handlers/knowledge-docs.service';
import { db } from '@/lib/db';
import { enqueueIntegrationEvent } from '@/lib/services/integrationOutbox';
import { notFoundResponse, successResponse, serverErrorResponse } from '@/lib/api/responses';

interface RouteContext {
  params: Promise<{ id: string }>;
}

async function handlePost(_req: NextRequest, context: RouteContext) {
  try {
    const { id } = await context.params;
    const doc = await knowledgeDocsService.getById(id);

    if (!doc) {
      return notFoundResponse('Knowledge document');
    }

    await db.transaction(async (tx) => {
      await enqueueIntegrationEvent(
        tx,
        {
          kind: 'rag',
          type: 'knowledge',
          documentId: id,
        },
        `manual-knowledge-ingest:${id}:${crypto.randomUUID()}`
      );
    });

    return successResponse(
      {
        success: true,
        chunksIngested: 0,
        target: 'rag-service',
        queued: true,
      },
      'Document ingestion queued'
    );
  } catch (error) {
    return serverErrorResponse(`Failed to trigger ingestion: ${error}`);
  }
}

export const POST = withAdminAuthContext(handlePost);
