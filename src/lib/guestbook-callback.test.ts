import { describe, expect, test } from 'bun:test';
import { guestbookOrigin, publicSignInCallback } from './guestbook-callback';
import { readBoundedBody } from './api/read-bounded-body';
import { GET as legacy } from '../app/api/v1/public/auth/complete/route';

const state = 's'.repeat(43);
const proof = 'c'.repeat(43);
const query = `?state=${state}&code_challenge=${proof}&code_challenge_method=S256`;
const endpoint = '/api/v1/public/auth/portfolio';

describe('guestbook redirect boundaries', () => {
  test('only the two exact S256 Admin callbacks survive sign-in', () => {
    for (const path of [endpoint, '/api/v1/public/auth/3d']) {
      const valid = path + query;
      expect(publicSignInCallback(valid)).toBe(valid);
      for (const invalid of [
        path,
        valid + '#fragment',
        valid + '&state=' + state,
        valid + '&guestbook_token=secret',
        valid + '&returnTo=https://bad.invalid/',
        valid.replace('S256', 'plain'),
        valid.replace(proof, 'wrong'),
        path + '/next' + query,
        '//bad.invalid' + valid,
        '/\\bad.invalid' + valid,
        'https://bad.invalid' + valid,
      ])
        expect(publicSignInCallback(invalid)).toBe('/');
    }
    for (const invalid of [undefined, '/dashboard', '/api/v1/public/auth/complete' + query])
      expect(publicSignInCallback(invalid)).toBe('/');
  });
  test('legacy sessions can only return to a clean guestbook URL', () => {
    const result = legacy();
    expect(result.status).toBe(303);
    expect(result.headers.get('Location')).toBe(guestbookOrigin() + '/guestbook');
    expect(result.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(result.headers.get('Cache-Control')).toContain('no-store');
    expect(result.headers.has('Set-Cookie')).toBe(false);
  });
  test('the JSON reader enforces byte length even without Content-Length', async () => {
    const request = () =>
      new Request('https://admin.example.invalid', { method: 'POST', body: '🎮' });
    expect(await readBoundedBody(request(), 4)).toBe('🎮');
    expect(await readBoundedBody(request(), 3)).toBeNull();
  });
});
