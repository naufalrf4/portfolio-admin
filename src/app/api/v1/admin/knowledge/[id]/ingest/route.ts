import { NextRequest } from 'next/server';
import { withAdminAuthContext } from '@/lib/api/middleware/auth';
import { eq, sql } from 'drizzle-orm';
import { knowledgeDocs } from '@/lib/db/schema';
import { db } from '@/lib/db';
import { enqueueIntegrationEvent } from '@/lib/services/integrationOutbox';
import { notFoundResponse, successResponse, serverErrorResponse } from '@/lib/api/responses';

interface RouteContext {
  params: Promise<{ id: string }>;
}

async function handlePost(_req: NextRequest, context: RouteContext) {
  try {
    const { id } = await context.params;
    const queued = await db.transaction(async (tx) => {
      // Hold this revision until the outbox entry commits, including against a concurrent delete.
      const [doc] = await tx
        .select({
          revision: sql<string>`to_char(${knowledgeDocs.updatedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
        })
        .from(knowledgeDocs)
        .where(eq(knowledgeDocs.id, id))
        .for('share');
      if (!doc) return false;
      await enqueueIntegrationEvent(
        tx,
        {
          kind: 'rag',
          type: 'knowledge',
          documentId: id,
          sourceRevision: doc.revision,
        },
        `manual-knowledge-ingest:${id}:${crypto.randomUUID()}`
      );
      return true;
    });
    if (!queued) return notFoundResponse('Knowledge document');

    return successResponse(
      {
        success: true,
        chunksIngested: 0,
        target: 'rag-service',
        queued: true,
      },
      'Document ingestion queued'
    );
  } catch {
    return serverErrorResponse('Failed to queue document ingestion');
  }
}

export const POST = withAdminAuthContext(handlePost);
