// Public still expects the legacy handoff. Never use that protocol for another app.
export function publicGuestbookReturn(value: string | null): URL | null {
  if (!value || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (url.origin === 'https://naufalrf.net' || url.origin === 'https://www.naufalrf.net')
      return url;
    const localAdmin = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/?$/.test(
      process.env.NEXTAUTH_URL || ''
    );
    if (localAdmin && ['http://localhost:3000', 'http://127.0.0.1:3000'].includes(url.origin))
      return url;
  } catch {
    return null;
  }
  return null;
}

export function publicSignInCallback(value?: string): string {
  if (!value || typeof value !== 'string' || !value.startsWith('/')) return '/';
  const base = 'https://admin.naufalrf.net';
  try {
    const url = new URL(value, base);
    if (url.origin !== base || url.hash || url.username || url.password) return '/';
    if (
      url.pathname === '/api/v1/public/auth/complete' ||
      url.pathname === '/api/v1/public/auth/3d'
    ) {
      return url.pathname + url.search;
    }
  } catch {
    return '/';
  }
  return '/';
}
