import type { NextRequest } from 'next/server';
import { previewPage } from '@/lib/api/handlers/cv-preview';
import { errorResponse, notFoundResponse, successResponse } from '@/lib/api/responses';
import { checkRateLimit } from '@/lib/services/rate-limiter';
import { getSubmissionContext } from '@/lib/api/submission-context';

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const page = params.get('page');
  if (params.size !== 1 || !page || !/^([1-9]|1[0-2])$/.test(page))
    return errorResponse('Choose a valid page.');
  const { ipHash } = getSubmissionContext(request);
  if (!checkRateLimit('cv:' + ipHash, { maxRequests: 60, windowMs: 60000 }).allowed)
    return errorResponse('Try again later.', 429);
  try {
    const preview = await previewPage(Number(page));
    if (!preview) return notFoundResponse('CV page');
    const response = successResponse(preview);
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.set('X-Robots-Tag', 'noindex');
    return response;
  } catch {
    return errorResponse('CV preview unavailable.', 503);
  }
}
