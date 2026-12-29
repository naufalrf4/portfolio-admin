import { describe, expect, test } from 'bun:test';
import { publicGuestbookReturn, publicSignInCallback } from './guestbook-callback';
import { readBoundedBody } from './api/read-bounded-body';

describe('guestbook redirect boundaries', () => {
  test('Public keeps its own fragment, 3D can only use the separate code flow', () => {
    const main = 'https://naufalrf.net/#guestbook';
    const legacy = '/api/v1/public/auth/complete?returnTo=' + encodeURIComponent(main);
    const proof =
      '/api/v1/public/auth/3d?state=test&code_challenge=test&code_challenge_method=S256';
    expect(publicGuestbookReturn(main)?.href).toBe(main);
    expect(publicSignInCallback(legacy)).toBe(legacy);
    expect(publicSignInCallback(proof)).toBe(proof);
    for (const value of [
      null,
      '',
      '//invalid.example',
      'https://naufalrf.net.invalid.example/',
      'https://name@naufalrf.net/',
      'https://3d.naufalrf.net/api/auth/callback',
      'https://links.naufalrf.net',
      'http://naufalrf.net',
      'https://naufalrf.net:444/',
      'javascript:alert(1)',
    ]) {
      expect(publicGuestbookReturn(value)).toBeNull();
    }
  });
  test('public sign-in only returns to the two Admin routes', () => {
    for (const value of [
      undefined,
      '/dashboard',
      '//invalid.example/api/v1/public/auth/3d',
      '/\\invalid.example/api/v1/public/auth/complete',
      'https://invalid.example',
      '/api/v1/public/auth/3d#fragment',
      '/api/v1/public/auth/3d/next',
    ]) {
      expect(publicSignInCallback(value)).toBe('/');
    }
  });
  test('the JSON reader enforces byte length even without Content-Length', async () => {
    const request = () =>
      new Request('https://admin.example.invalid', { method: 'POST', body: '🎮' });
    expect(await readBoundedBody(request(), 4)).toBe('🎮');
    expect(await readBoundedBody(request(), 3)).toBeNull();
  });
});
