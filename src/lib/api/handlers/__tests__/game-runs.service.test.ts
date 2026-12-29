import { afterEach, beforeAll, expect, spyOn, test } from 'bun:test';
import { eq, inArray, sql } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { rounds, runLifetimeMs, type Game } from '@naufalrf/contracts/arcade';
import { GET, POST } from '@/app/api/v1/public/games/[action]/route';
import { db } from '@/lib/db';
import { gameRuns } from '@/lib/db/schema';
import { startRun } from '../game-runs.service';

const url =
  process.env.ARCADE_DB_TEST === '1' && process.env.DATABASE_URL
    ? new URL(process.env.DATABASE_URL)
    : undefined;
const isolated = url?.hostname === '127.0.0.1' && url.pathname.startsWith('/arcade_test');
const arcadeTest = test.skipIf(!isolated);
const ids: string[] = [];

beforeAll(async () => {
  if (!isolated) return;
  const [target] = await db.execute(sql`select current_database() as name`);
  expect(target.name).toBe(url!.pathname.slice(1));
});

afterEach(async () => {
  if (ids.length) await db.delete(gameRuns).where(inArray(gameRuns.id, ids.splice(0)));
});

async function start(game: Game) {
  const run = await startRun(game, 'Player ' + crypto.randomUUID().slice(0, 8));
  ids.push(run.turn.id);
  return run;
}

const endpoint = 'https://admin.example.invalid/api/v1/public/games/';
function get(action: string, query = '') {
  return GET(new NextRequest(endpoint + action + query), { params: Promise.resolve({ action }) });
}

function post(action: string, body: unknown, headers: Record<string, string> = {}) {
  const request = new NextRequest(endpoint + action, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-portfolio-source-app': '3d-astro',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return POST(request, { params: Promise.resolve({ action }) });
}

async function failure(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(await response.json()).toEqual({ success: false, error: { message: expect.any(String) } });
}

async function readRun(id: string) {
  const [row] = await db
    .select({
      round: gameRuns.round,
      score: gameRuns.score,
      lives: gameRuns.lives,
      finishedAt: gameRuns.finishedAt,
      roundStartedAt: gameRuns.roundStartedAt,
    })
    .from(gameRuns)
    .where(eq(gameRuns.id, id));
  return row;
}

// Age only this test's active round. The production timing checks run against the real clock.
function ageRound(id: string) {
  return db
    .update(gameRuns)
    .set({
      startedAt: sql`${gameRuns.startedAt} - interval '15 seconds'`,
      roundStartedAt: sql`${gameRuns.roundStartedAt} - interval '15 seconds'`,
    })
    .where(eq(gameRuns.id, id));
}

function expire(id: string) {
  return db
    .update(gameRuns)
    .set({
      startedAt: new Date(Date.now() - runLifetimeMs - 1000).toISOString(),
    })
    .where(eq(gameRuns.id, id));
}

arcadeTest(
  'the game API rejects untrusted callers, aliases, extra fields and oversized bodies',
  async () => {
    const body = { game: 'echo', alias: 'Player', turnstileToken: ' ' };
    await failure(await get('__proto__'), 404);
    await failure(await get('rush', '?page=2'), 404);
    await failure(await post('echo', body), 404);
    await failure(await post('start', body, { origin: 'https://example.invalid' }), 403);
    await failure(await post('start', body, { 'x-portfolio-source-app': 'public-astro' }), 403);
    await failure(await post('start', body, { 'content-type': 'text/plain' }), 403);
    await failure(await post('start', '{'), 400);
    await failure(await post('start', 'x'.repeat(3073)), 413);
    await failure(await post('start', { ...body, game: 'constructor' }), 400);
    await failure(await post('start', { ...body, alias: 'ＡＤＭＩＮ' }), 400);
    await failure(await post('start', { ...body, alias: '<strong>' }), 400);
    await failure(await post('start', { ...body, turnstileToken: '' }), 400);
    await failure(await post('start', { ...body, score: 9999 }), 400);
    await failure(await post('turn', 'x'.repeat(321)), 413);
  }
);

arcadeTest(
  'start is server-owned and invalid sessions, early moves and score overrides leave it unchanged',
  async () => {
    const { turn, token } = await start('echo');
    const other = await start('circuit');
    const { id, board } = turn;
    expect(token.length).toBe(43);
    expect(turn).toEqual({
      id,
      game: 'echo',
      board: expect.stringMatching(/^[0-8]{3}$/),
      score: 0,
      lives: 3,
      streak: 0,
      round: 0,
      done: false,
    });
    const input = { id, token, round: '0', moves: board };
    const original = await readRun(id);
    await failure(await post('turn', input), 409);
    await failure(await post('turn', { ...input, round: String(rounds) }), 400);
    await failure(await post('turn', { ...input, moves: '999' }), 400);
    await failure(await post('turn', { ...input, token: 'bad' }), 400);
    expect(await readRun(id)).toEqual(original);
    await ageRound(id);
    const ready = await readRun(id);
    await failure(await post('turn', { ...input, score: 5000 }), 400);
    await failure(await post('turn', { ...input, token: other.token }), 409);
    await failure(await post('turn', { ...input, id: crypto.randomUUID() }), 409);
    await failure(await post('turn', { ...input, moves: '0' }), 409);
    await failure(await post('turn', { ...input, round: '1' }), 409);
    await expire(id);
    await failure(await post('turn', input), 409);
    expect(await readRun(id)).toEqual(ready);
  }
);

arcadeTest(
  'concurrent retries award a round once and a competing answer cannot replace the winner',
  async () => {
    const {
      turn: { id, board },
      token,
    } = await start('echo');
    await ageRound(id);
    const first = { id, token, round: '0', moves: board };
    const responses = await Promise.all(Array.from({ length: 8 }, () => post('turn', first)));
    const results = await Promise.all(responses.map((response) => response.json()));
    expect(results[0]).toEqual({
      success: true,
      data: {
        turn: {
          id,
          game: 'echo',
          board: expect.stringMatching(/^[0-8]{3}$/),
          score: 450,
          lives: 3,
          streak: 0,
          round: 1,
          done: false,
        },
      },
    });
    for (const result of results) expect(result).toEqual(results[0]);
    expect(await readRun(id)).toMatchObject({ score: 450, round: 1 });
    await ageRound(id);
    const next = results[0].data.turn.board;
    const answers = [next, String((Number(next[0]) + 1) % 9) + next.slice(1)];
    const attempt = (moves: string) => post('turn', { id, token, round: '1', moves });
    const pair = await Promise.all(answers.map(attempt));
    expect(pair.map((result) => result.status).sort()).toEqual([200, 409]);
    const winner = pair[0].ok ? 0 : 1;
    const accepted = await pair[winner].json();
    const saved = await readRun(id);
    expect(saved).toMatchObject({ round: 2, score: winner ? 450 : 900, lives: winner ? 2 : 3 });
    expect(await (await attempt(answers[winner])).json()).toEqual(accepted);
    await failure(await attempt(answers[1 - winner]), 409);
    await failure(await post('turn', first), 409);
    expect(await readRun(id)).toEqual(saved);
  }
);

arcadeTest('the final score is immutable and expiry closes even the last retry', async () => {
  const run = await start('rush');
  const { id } = run.turn;
  let turn = run.turn;
  let input;
  for (let round = 0; round < rounds; round++) {
    await ageRound(id);
    input = { id, token: run.token, round: String(round), moves: turn.board };
    const response = await post('turn', input);
    expect(response.status).toBe(200);
    turn = (await response.json()).data.turn;
    expect(turn.score).toBe(600 + 1200 * round);
  }
  expect(turn).toMatchObject({ done: true, board: '', round: rounds, lives: 3 });
  const saved = await readRun(id);
  expect(saved.finishedAt).not.toBeNull();
  expect((await (await post('turn', input)).json()).data.turn).toEqual(turn);
  await failure(await post('turn', { ...input, moves: '111' }), 409);
  expect(await readRun(id)).toEqual(saved);
  await expire(id);
  await failure(await post('turn', input), 409);
  expect(await readRun(id)).toEqual(saved);
});

arcadeTest(
  'the sprint leaderboard only accepts completed runs with timed lane and pose checks',
  async () => {
    const { turn: first, token } = await start('sprint');
    const id = first.id;
    const leaders = async () => (await (await get('sprint')).json()).data.leaders;
    const initial = await leaders();
    let turn = first;
    for (let i = 0; i < rounds; i++) {
      const moves = turn.board.replace(/4/g, '6');
      const input = { id, token, round: String(i), moves };
      if (i === 0 || i === rounds - 1) await failure(await post('turn', input), 409);
      await ageRound(id);
      if (i === 0) await failure(await post('turn', { ...input, moves: moves.slice(0, -1) }), 409);
      expect(await leaders()).toEqual(initial);
      const response = await post('turn', input);
      expect(response.status).toBe(200);
      turn = (await response.json()).data.turn;
      expect(turn.done).toBe(i === rounds - 1);
    }
    expect(turn).toMatchObject({ game: 'sprint', round: 8, score: 21800, lives: 3 });
    expect(await leaders()).toContainEqual({ alias: expect.any(String), score: 21800 });
  }
);

arcadeTest(
  'public GET returns only the top ten completed, positive, visible scores in stable tie order',
  async () => {
    const time = Date.now() - 60000;
    const prefix = crypto.randomUUID().slice(0, 8);
    const result = (i: number, score: number) => ({
      id: crypto.randomUUID(),
      game: 'circuit' as const,
      alias: prefix + ' ' + i,
      board: '',
      tokenHash: 'fixture',
      score,
      round: rounds,
      startedAt: new Date(time - 10000).toISOString(),
      finishedAt: new Date(time + (i === 2 ? 0 : 1000)).toISOString(),
    });
    const excluded = [
      { ...result(11, 9999), hiddenAt: new Date(time + 5000).toISOString() },
      { ...result(12, 9999), finishedAt: null, round: 1 },
      { ...result(13, 9999), game: 'echo' as const },
      result(14, 0),
    ];
    // Sort above any normal run without touching other tests' results.
    const fixtures = Array.from({ length: 11 }, (_, i) => result(i, i < 3 ? 6000 : 6000 - i));
    ids.push(...excluded.map((row) => row.id), ...fixtures.map((row) => row.id));
    await db.insert(gameRuns).values(excluded);
    const before = await (await get('circuit')).json();
    expect(
      before.data.leaders.some(({ alias }: { alias: string }) => alias.startsWith(prefix))
    ).toBe(false);
    await db.insert(gameRuns).values(fixtures);
    const tied = fixtures.slice(0, 2).sort((a, b) => a.id.localeCompare(b.id));
    const leaders = [fixtures[2], ...tied, ...fixtures.slice(3, 10)].map(({ alias, score }) => ({
      alias,
      score,
    }));
    const response = await get('circuit');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toEqual({ success: true, data: { leaders } });
  }
);

arcadeTest('ranked start requires a valid fresh arcade proof for an allowed host', async () => {
  const saved = { key: process.env.TURNSTILE_SECRET_KEY, hosts: process.env.TURNSTILE_HOSTNAMES };
  const host = 'game.example.invalid';
  process.env.TURNSTILE_SECRET_KEY = 'local-test-only';
  process.env.TURNSTILE_HOSTNAMES = host;
  const results = [
    { success: false, 'error-codes': ['timeout-or-duplicate'] },
    { success: true, action: 'guestbook', hostname: host },
    { success: true, action: 'arcade', hostname: 'unknown.example.invalid' },
    { success: true, action: 'arcade', hostname: host },
  ];
  const proof = spyOn(globalThis, 'fetch').mockImplementation((async (
    input: unknown,
    init?: RequestInit
  ) => {
    expect(input).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
    expect(init?.method).toBe('POST');
    const data = new URLSearchParams(String(init?.body));
    expect(data.get('response')).toBe('sample-proof');
    return Response.json(results.shift());
  }) as typeof fetch);
  try {
    const submit = () =>
      post(
        'start',
        { game: 'circuit', alias: '  Test  Pilot ', turnstileToken: 'sample-proof' },
        { 'x-forwarded-for': '192.0.2.56' }
      );
    for (let i = 0; i < 3; i++) await failure(await submit(), 400);
    const r = await submit();
    expect(r.status).toBe(200);
    const {
      data: { turn, token },
    } = await r.json();
    ids.push(turn.id);
    expect(token.length).toBe(43);
    expect(turn.score).toBe(0);
    expect(turn.game).toBe('circuit');
    expect(proof).toHaveBeenCalledTimes(4);
    const [record] = await db
      .select({ alias: gameRuns.alias })
      .from(gameRuns)
      .where(eq(gameRuns.id, turn.id));
    expect(record.alias).toBe('Test Pilot');
  } finally {
    proof.mockRestore();
    if (saved.key === undefined) delete process.env.TURNSTILE_SECRET_KEY;
    else process.env.TURNSTILE_SECRET_KEY = saved.key;
    if (saved.hosts === undefined) delete process.env.TURNSTILE_HOSTNAMES;
    else process.env.TURNSTILE_HOSTNAMES = saved.hosts;
  }
});
