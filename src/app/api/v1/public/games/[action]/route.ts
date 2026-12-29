import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { games, playerAlias, rounds, type Game } from '@naufalrf/contracts/arcade';
import { leaders, playTurn, startRun } from '@/lib/api/handlers/game-runs.service';
import { getSubmissionContext } from '@/lib/api/submission-context';
import { readBoundedBody } from '@/lib/api/read-bounded-body';
import { checkRateLimit } from '@/lib/services/rate-limiter';
import { validateTurnstileToken } from '@/lib/services/turnstile';

type Context = { params: Promise<{ action: string }> };
const isGame = (name: string): name is Game => Object.prototype.hasOwnProperty.call(games, name);
const start = z.strictObject({
  game: z.custom<Game>((value) => typeof value === 'string' && isGame(value)),
  alias: z.string().max(64).transform(playerAlias).pipe(z.string().min(2)),
  turnstileToken: z.string().min(1).max(2048),
});
const turn = z.strictObject({
  id: z.uuid(),
  token: z.string().regex(/^[\w-]{43}$/),
  round: z
    .string()
    .regex(/^\d$/)
    .transform(Number)
    .pipe(z.number().max(rounds - 1)),
  moves: z.string().regex(/^[0-8]{1,12}$/),
});
const headers = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' };
const failure = (status: number) =>
  NextResponse.json(
    { success: false, error: { message: 'Unable to process the game.' } },
    { status, headers }
  );
const success = (data: unknown) => NextResponse.json({ success: true, data }, { headers });

export async function GET(request: NextRequest, { params }: Context) {
  const { action } = await params;
  if (!isGame(action) || request.nextUrl.search) return failure(404);
  try {
    return success({ leaders: await leaders(action) });
  } catch {
    return failure(503);
  }
}

export async function POST(request: NextRequest, { params }: Context) {
  const { action } = await params;
  if (action !== 'start' && action !== 'turn') return failure(404);
  if (
    request.nextUrl.search ||
    request.headers.has('origin') ||
    request.headers.get('x-portfolio-source-app') !== '3d-astro' ||
    request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
  )
    return failure(403);
  const { ipHash, ipAddress } = getSubmissionContext(request);
  const limit = checkRateLimit('game:' + action + ':' + ipHash, {
    maxRequests: action === 'start' ? 10 : 60,
    windowMs: 60000,
  });
  if (!limit.allowed) return failure(429);
  let input: unknown;
  try {
    const raw = await readBoundedBody(request, action === 'start' ? 3072 : 320);
    if (raw === null) return failure(413);
    input = JSON.parse(raw);
  } catch {
    return failure(400);
  }
  try {
    if (action === 'start') {
      const parsed = start.safeParse(input);
      if (!parsed.success) return failure(400);
      const { turnstileToken, alias, game } = parsed.data;
      const check = await validateTurnstileToken({
        token: turnstileToken,
        expectedAction: 'arcade',
        remoteIp: ipAddress ?? undefined,
      });
      if (!check.success) return failure(check.status || 403);
      return success(await startRun(game, alias));
    }
    const parsed = turn.safeParse(input);
    if (!parsed.success) return failure(400);
    const { id, token, round, moves } = parsed.data;
    const result = await playTurn(id, token, round, moves);
    return result ? success({ turn: result }) : failure(409);
  } catch {
    return failure(503);
  }
}
