import { games, runLifetimeMs, type Game } from '@naufalrf/contracts/arcade';
import { and, desc, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/lib/db';
import { gameRuns } from '@/lib/db/schema';

const pageSize = 20;
const visibilityChange = z.strictObject({ id: z.uuid(), hidden: z.boolean() });

export type GameLogQuery = { game?: string | string[]; page?: string | string[] };

export function parseGameLogQuery({ game, page }: GameLogQuery) {
  return {
    game:
      typeof game === 'string' && Object.prototype.hasOwnProperty.call(games, game)
        ? (game as Game)
        : undefined,
    page: typeof page === 'string' && /^[1-9]\d{0,4}$/.test(page) ? Number(page) : 1,
  };
}

type RunState = Pick<
  typeof gameRuns.$inferSelect,
  'startedAt' | 'finishedAt' | 'lives' | 'score' | 'hiddenAt'
>;

export function gameRunSummary(run: RunState, now: number) {
  const expired = now - Date.parse(run.startedAt) >= runLifetimeMs;
  const status = run.finishedAt
    ? run.lives > 0
      ? 'Completed'
      : 'Out of lives'
    : expired
      ? 'Expired'
      : 'Playing';
  const visibility =
    run.finishedAt && run.score > 0 ? (run.hiddenAt ? 'Hidden' : 'Eligible') : 'Unranked';
  return { status, visibility };
}

export async function listGameLogs(query: GameLogQuery) {
  const { game, page } = parseGameLogQuery(query);
  const rows = await db
    .select({
      id: gameRuns.id,
      game: gameRuns.game,
      alias: gameRuns.alias,
      score: gameRuns.score,
      round: gameRuns.round,
      lives: gameRuns.lives,
      startedAt: gameRuns.startedAt,
      finishedAt: gameRuns.finishedAt,
      hiddenAt: gameRuns.hiddenAt,
    })
    .from(gameRuns)
    .where(game && eq(gameRuns.game, game))
    .orderBy(desc(gameRuns.startedAt), desc(gameRuns.id))
    .limit(pageSize + 1)
    .offset((page - 1) * pageSize);

  const now = Date.now();
  return {
    game,
    page,
    hasNext: rows.length > pageSize,
    runs: rows.slice(0, pageSize).map((run) => ({ ...run, ...gameRunSummary(run, now) })),
  };
}

export async function setGameVisibility(input: unknown) {
  const parsed = visibilityChange.safeParse(input);
  if (!parsed.success) return false;
  const { id, hidden } = parsed.data;
  const [changed] = await db
    .update(gameRuns)
    .set({ hiddenAt: hidden ? sql`now()` : null })
    .where(
      and(
        eq(gameRuns.id, id),
        isNotNull(gameRuns.finishedAt),
        gt(gameRuns.score, 0),
        hidden ? isNull(gameRuns.hiddenAt) : isNotNull(gameRuns.hiddenAt)
      )
    )
    .returning({ id: gameRuns.id });
  return Boolean(changed);
}
