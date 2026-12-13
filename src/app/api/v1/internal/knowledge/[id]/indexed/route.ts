import { NextRequest } from 'next/server';
import { knowledgeDocsService } from '@/lib/api/handlers/knowledge-docs.service';
import { successResponse, notFoundResponse, errorResponse, serverErrorResponse } from '@/lib/api/responses';
import { withServiceAuth } from '@/lib/api/middleware/auth';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export const PATCH = withServiceAuth<RouteContext>(
  async (req: NextRequest, context?: RouteContext) => {
    try {
      if (!context) {
        return serverErrorResponse('Missing route context');
      }

      const { id } = await context.params;
      const body = (await req.json().catch(() => null)) as { sourceRevision?: unknown } | null;
      const sourceRevision = body?.sourceRevision;
      if (
        typeof sourceRevision !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-](?:0\d|1[0-4])(?::?\d{2})?)$/i.test(sourceRevision) ||
        !Number.isFinite(Date.parse(sourceRevision))
      ) {
        return errorResponse('A valid source revision is required', 400, 'INVALID_SOURCE_REVISION');
      }
      const doc = await knowledgeDocsService.getById(id);

      if (!doc) {
        return notFoundResponse('Knowledge document');
      }

      const updated = await knowledgeDocsService.markIndexed(id, sourceRevision);
      return successResponse({ success: updated !== null, stale: updated === null });
    } catch {
      return serverErrorResponse('Failed to mark document as indexed');
    }
  }
);
