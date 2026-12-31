import { z } from 'zod';

export const guestbookNonce = z.string().regex(/^[a-zA-Z0-9_-]{43}$/);
const authorization = z.strictObject({
  code_challenge: guestbookNonce,
  state: guestbookNonce,
  code_challenge_method: z.literal('S256'),
});

export function guestbookAuthorization(params: URLSearchParams) {
  if (params.size !== 3) return null;
  const parsed = authorization.safeParse(Object.fromEntries(params));
  return parsed.success ? parsed.data : null;
}

const callbackPaths = new Set(['/api/v1/public/auth/3d', '/api/v1/public/auth/portfolio']);

export function guestbookOrigin() {
  const local = /^http:\/\/(localhost|127\.0\.0\.1):3001\/?$/.exec(process.env.NEXTAUTH_URL ?? '');
  return local ? `http://${local[1]}:3000` : 'https://naufalrf.net';
}

export function publicSignInCallback(value?: string): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 512) return '/';
  const base = 'https://admin.naufalrf.net';
  try {
    const url = new URL(value, base);
    if (url.origin !== base || url.hash || url.username || url.password) return '/';
    if (callbackPaths.has(url.pathname) && guestbookAuthorization(url.searchParams)) {
      return url.pathname + url.search;
    }
  } catch {
    return '/';
  }
  return '/';
}
