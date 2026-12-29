import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { auth } from '@/lib/auth';
import { exchangeGuestbookCode, issueGuestbookCode } from '@/lib/guestbook-handoff';
import { readBoundedBody } from '@/lib/api/read-bounded-body';
import { getSubmissionContext } from '@/lib/api/submission-context';
import { checkRateLimit } from '@/lib/services/rate-limiter';

const origin = 'https://3d.naufalrf.net';
const headers = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
};
const nonce = z.string().regex(/^[a-zA-Z0-9_-]{43}$/);
const proof = z.strictObject({ code: nonce, verifier: nonce, state: nonce });
const authorization = z.strictObject({
  code_challenge: nonce,
  state: nonce,
  code_challenge_method: z.literal('S256'),
});
const denied = () => NextResponse.redirect(new URL('/auth/error', origin), { headers });

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const accepted = authorization.safeParse(Object.fromEntries(params));
  if (!accepted.success || params.size !== 3) return denied();
  try {
    const session = await auth();
    if (!session?.user?.id || !session.user.email) return denied();
    const limit = checkRateLimit('guestbook-issue:' + session.user.id, {
      maxRequests: 8,
      windowMs: 5 * 60_000,
    });
    if (!limit.allowed) return denied();
    const { code_challenge: challenge, state } = accepted.data;
    const code = await issueGuestbookCode(session.user.id, challenge, state);
    const callback = new URL('/api/auth/callback', origin);
    callback.searchParams.set('code', code);
    callback.searchParams.set('state', state);
    return NextResponse.redirect(callback, { headers });
  } catch {
    return denied();
  }
}

function failure(status: number) {
  return NextResponse.json({ success: false }, { status, headers });
}

export async function POST(request: NextRequest) {
  // Only a server exchange is expected here. This route never takes a visitor identity.
  if (
    request.nextUrl.search ||
    request.headers.has('origin') ||
    request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
  ) {
    return failure(400);
  }
  const { ipHash } = getSubmissionContext(request);
  const limit = checkRateLimit('guestbook-exchange:' + ipHash, {
    maxRequests: 30,
    windowMs: 60_000,
  });
  if (!limit.allowed) return failure(429);
  let input: unknown;
  try {
    const raw = await readBoundedBody(request, 512);
    if (raw === null) return failure(413);
    input = JSON.parse(raw);
  } catch {
    return failure(400);
  }
  const parsed = proof.safeParse(input);
  if (!parsed.success) return failure(400);
  try {
    const { code, verifier, state } = parsed.data;
    const grant = await exchangeGuestbookCode(code, verifier, state);
    if (!grant) return failure(401);
    return NextResponse.json({ success: true, data: grant }, { headers });
  } catch {
    return failure(503);
  }
}
