import { randomBytes } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { auth } from '@/lib/auth';
import {
  guestbookAuthorization,
  guestbookNonce as nonce,
  guestbookOrigin,
} from '@/lib/guestbook-callback';
import { exchangeGuestbookCode, issueGuestbookCode } from '@/lib/guestbook-handoff';
import type { GuestbookAudience } from '@/lib/guestbook-token';
import { checkRateLimit } from '@/lib/services/rate-limiter';
import { readBoundedBody } from './read-bounded-body';
import { getSubmissionContext } from './submission-context';

const headers = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
};
const proof = z.strictObject({ code: nonce, verifier: nonce, state: nonce });

function publicForm(code: string, state: string) {
  const callback = new URL('/api/auth/guestbook-callback', guestbookOrigin()).href;
  const scriptNonce = randomBytes(18).toString('base64');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Returning to the guestbook</title></head><body>
<form method="post" action="${callback}">
<input type="hidden" name="code" value="${code}">
<input type="hidden" name="state" value="${state}">
<button type="submit">Continue to the guestbook</button>
</form><script nonce="${scriptNonce}">document.forms[0].submit()</script></body></html>`;
  return new NextResponse(html, {
    headers: {
      ...headers,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; script-src 'nonce-${scriptNonce}'; form-action ${callback}`,
      // A navigation POST with no-referrer sends a null Origin. Share only the fixed Admin origin.
      'Referrer-Policy': 'strict-origin',
    },
  });
}

export async function authorizeGuestbook(request: NextRequest, audience: GuestbookAudience) {
  const origin = audience === 'public-astro' ? guestbookOrigin() : 'https://3d.naufalrf.net';
  const denied = () => NextResponse.redirect(new URL('/auth/error', origin), { headers });
  const accepted = guestbookAuthorization(request.nextUrl.searchParams);
  if (!accepted) return denied();
  try {
    const session = await auth();
    if (!session?.user?.id || !session.user.email) return denied();
    const limit = checkRateLimit('guestbook-issue:' + session.user.id, {
      maxRequests: 8,
      windowMs: 5 * 60_000,
    });
    if (!limit.allowed) return denied();
    const { code_challenge: challenge, state } = accepted;
    const code = await issueGuestbookCode(audience, session.user.id, challenge, state);
    if (audience === 'public-astro') return publicForm(code, state);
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

export async function redeemGuestbook(request: NextRequest, audience: GuestbookAudience) {
  const isForm = audience === 'public-astro';
  const type = isForm ? 'application/x-www-form-urlencoded' : 'application/json';
  if (
    request.nextUrl.search ||
    request.headers.has('origin') ||
    request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== type
  )
    return failure(400);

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
    if (isForm) {
      const params = new URLSearchParams(raw);
      if (params.size !== 3) return failure(400);
      input = Object.fromEntries(params);
    } else {
      input = JSON.parse(raw);
    }
  } catch {
    return failure(400);
  }
  const parsed = proof.safeParse(input);
  if (!parsed.success) return failure(400);
  try {
    const { code, verifier, state } = parsed.data;
    const grant = await exchangeGuestbookCode(audience, code, verifier, state);
    if (!grant) return failure(401);
    return NextResponse.json({ success: true, data: grant }, { headers });
  } catch {
    return failure(503);
  }
}
