import type { NextRequest } from 'next/server';
import { authorizeGuestbook, redeemGuestbook } from '@/lib/api/guestbook-auth';

export function GET(request: NextRequest) {
  return authorizeGuestbook(request, 'public-astro');
}

export function POST(request: NextRequest) {
  return redeemGuestbook(request, 'public-astro');
}
