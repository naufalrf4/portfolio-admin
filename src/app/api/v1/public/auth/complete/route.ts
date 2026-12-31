import { NextResponse } from 'next/server';
import { guestbookOrigin } from '@/lib/guestbook-callback';

// Old sign-in tabs can restart from a clean location. Never mint a bearer redirect.
export function GET() {
  return NextResponse.redirect(new URL('/guestbook', guestbookOrigin()), {
    status: 303,
    headers: { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' },
  });
}
