import { expect, spyOn, test } from 'bun:test';
import { inArray, sql } from 'drizzle-orm';
import { rounds, runLifetimeMs } from '@naufalrf/contracts/arcade';
import { changeGameVisibility } from '@/app/(dashboard)/logs/games/actions';
import { requireGameLogAccess } from '@/app/(dashboard)/logs/games/access';
import * as auth from '@/lib/auth';
import * as security from '@/lib/auth-security';
import { db } from '@/lib/db';
import { gameRuns } from '@/lib/db/schema';
import * as logs from '../game-logs.service';
import { leaders } from '../game-runs.service';

test('the log filter only accepts known game IDs and bounded integer pages', () => {
  expect(logs.parseGameLogQuery({ game: 'echo', page: '23' })).toEqual({ game: 'echo', page: 23 });
  expect(logs.parseGameLogQuery({ game: 'sprint' })).toEqual({ game: 'sprint', page: 1 });
  for (const game of ['toString', '__proto__', 'unknown', ['rush', 'echo']]) {
    expect(logs.parseGameLogQuery({ game }).game).toBeUndefined();
  }
  for (const page of ['0', '-4', '3.2', '1e4', '9999999999', ['1', '2']]) {
    expect(logs.parseGameLogQuery({ page }).page).toBe(1);
  }
});

test('finished results stay eligible after expiry, unfinished runs never qualify', () => {
  const startedAt = '2026-01-01T07:00:00+07:00';
  const run = { startedAt, finishedAt: null, hiddenAt: null, lives: 2, score: 500 };
  const expiry = Date.parse(startedAt) + runLifetimeMs;
  expect(logs.gameRunSummary(run, expiry - 1)).toEqual({
    status: 'Playing',
    visibility: 'Unranked',
  });
  expect(logs.gameRunSummary(run, expiry)).toEqual({ status: 'Expired', visibility: 'Unranked' });
  const done = { ...run, finishedAt: new Date(expiry - 1).toISOString() };
  expect(logs.gameRunSummary(done, expiry)).toEqual({
    status: 'Completed',
    visibility: 'Eligible',
  });
  expect(logs.gameRunSummary({ ...done, hiddenAt: done.finishedAt }, expiry).visibility).toBe(
    'Hidden'
  );
  expect(logs.gameRunSummary({ ...done, lives: 0, score: 0 }, expiry)).toEqual({
    status: 'Out of lives',
    visibility: 'Unranked',
  });
});

test('moderation rejects malformed and score-editing requests before any query', async () => {
  const id = crypto.randomUUID();
  expect(await logs.setGameVisibility({ id: 'bad', hidden: true })).toBe(false);
  expect(await logs.setGameVisibility({ id, hidden: 'false' })).toBe(false);
  expect(await logs.setGameVisibility({ id, hidden: true, score: 99 })).toBe(false);
});

test('each action requires a live, allowed Admin session and denies demo writes', async () => {
  const session = spyOn(auth, 'safeAuth').mockResolvedValue(null);
  const allowed = spyOn(security, 'isEmailAllowed').mockReturnValue(false);
  const demo = spyOn(auth, 'isDemoAuthEnabled').mockReturnValue(false);
  const update = spyOn(logs, 'setGameVisibility').mockResolvedValue(false);
  const user = { id: 'test', email: 'fixture@example.invalid' };
  const expires = new Date(Date.now() + 60000).toISOString();
  const hide = () => changeGameVisibility(crypto.randomUUID(), true);
  try {
    await expect(hide()).rejects.toThrow('NEXT_REDIRECT');
    session.mockResolvedValue({ user: { ...user, role: 'ADMIN' }, expires });
    await expect(hide()).rejects.toThrow('NEXT_REDIRECT');
    allowed.mockReturnValue(true);
    session.mockResolvedValue({ user: { ...user, role: 'USER' }, expires });
    await expect(hide()).rejects.toThrow('NEXT_REDIRECT');
    session.mockResolvedValue({ user: { ...user, role: 'ADMIN' }, expires });
    demo.mockReturnValue(true);
    expect(await hide()).toBe('Demo mode is read-only.');
    expect(update).not.toHaveBeenCalled();
    demo.mockReturnValue(false);
    expect(await requireGameLogAccess()).toEqual({ canModerate: true });
  } finally {
    session.mockRestore();
    allowed.mockRestore();
    demo.mockRestore();
    update.mockRestore();
  }
});

const url =
  process.env.ARCADE_DB_TEST === '1' && process.env.DATABASE_URL
    ? new URL(process.env.DATABASE_URL)
    : undefined;
const isolated = url?.hostname === '127.0.0.1' && url.pathname.startsWith('/arcade_test');

test.skipIf(!isolated)(
  'filtered logs page safely and hide/restore only leaderboard visibility',
  async () => {
    const [target] = await db.execute(sql`select current_database() as name`);
    expect(target.name).toBe(url!.pathname.slice(1));
    const now = Date.now();
    const fixtures = Array.from({ length: 22 }, (_, i) => ({
      id: crypto.randomUUID(),
      game: i === 21 ? ('rush' as const) : ('echo' as const),
      alias: 'Player ' + i,
      tokenHash: 'test',
      board: 'test',
      lastMoves: '123',
      score: i === 19 ? 0 : i * 100,
      round: i === 18 ? 1 : rounds,
      startedAt: new Date(now + i * 1000).toISOString(),
      finishedAt: i === 18 ? null : new Date(now + i * 1000 + 700).toISOString(),
    }));
    const winner = fixtures[20];
    const keys = fixtures.map((row) => row.id);
    const hide = (index: number) =>
      logs.setGameVisibility({ id: fixtures[index].id, hidden: true });
    const ranked = async () => (await leaders('echo')).some((row) => row.alias === winner.alias);
    try {
      await db.insert(gameRuns).values(fixtures);
      const first = await logs.listGameLogs({ game: 'echo' });
      expect(first.hasNext).toBe(true);
      expect(first.runs).toHaveLength(20);
      expect(first.runs.every((row) => row.game === 'echo')).toBe(true);
      expect(first.runs[0].id).toBe(winner.id);
      for (const key of ['tokenHash', 'board', 'lastMoves'])
        expect(first.runs[0]).not.toHaveProperty(key);
      const next = await logs.listGameLogs({ game: 'echo', page: '2' });
      expect(next.runs[0].id).toBe(fixtures[0].id);
      expect(await hide(18)).toBe(false);
      expect(await hide(19)).toBe(false);
      expect(await ranked()).toBe(true);
      expect((await Promise.all([hide(20), hide(20)])).sort()).toEqual([false, true]);
      expect(await ranked()).toBe(false);
      const hidden = (await logs.listGameLogs({ game: 'echo' })).runs[0];
      expect(hidden).toMatchObject({
        visibility: 'Hidden',
        score: winner.score,
        alias: winner.alias,
      });
      expect(await logs.setGameVisibility({ id: winner.id, hidden: false })).toBe(true);
      expect(await ranked()).toBe(true);
    } finally {
      await db.delete(gameRuns).where(inArray(gameRuns.id, keys));
    }
  }
);
