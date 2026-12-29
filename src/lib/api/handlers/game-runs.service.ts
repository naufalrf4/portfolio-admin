import { createHash, randomBytes, randomInt } from 'node:crypto';
import { and, asc, desc, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import { boardFor, evaluateTurn, runLifetimeMs, type Game } from '@naufalrf/contracts/arcade';
import { db } from '@/lib/db';
import { gameRuns } from '@/lib/db/schema';

type Run = typeof gameRuns.$inferSelect;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

function publicTurn({ id, game, round, score, streak, lives, board, finishedAt }: Run) {
  return {
    id,
    game,
    round,
    score,
    streak,
    lives,
    board: finishedAt ? '' : board,
    done: Boolean(finishedAt),
  };
}

export async function startRun(game: Game, alias: string) {
  const token = randomBytes(32).toString('base64url');
  const [run] = await db
    .insert(gameRuns)
    .values({
      game,
      alias,
      tokenHash: digest(token),
      board: boardFor(game, 0, randomInt),
    })
    .returning();
  return { token, turn: publicTurn(run) };
}

export async function playTurn(id: string, token: string, round: number, moves: string) {
  return db.transaction(async (tx) => {
    // One board per turn. Concurrent submits serialize here, so an interrupted
    // response can safely be retried without awarding the same points twice.
    const [run] = await tx
      .select()
      .from(gameRuns)
      .where(and(eq(gameRuns.id, id), eq(gameRuns.tokenHash, digest(token))))
      .for('update');
    if (!run || run.hiddenAt || Date.now() - Date.parse(run.startedAt) >= runLifetimeMs) return;
    if (round === run.round - 1 && moves === run.lastMoves) return publicTurn(run);
    if (run.finishedAt || run.round !== round) return;
    const next = evaluateTurn(run, moves);
    if (!next || Date.now() - Date.parse(run.roundStartedAt) < next.minimumMs) return;
    const [saved] = await tx
      .update(gameRuns)
      .set({
        round: next.round,
        lives: next.lives,
        score: next.score,
        streak: next.streak,
        lastMoves: moves,
        roundStartedAt: sql`clock_timestamp()`,
        board: next.done ? '' : boardFor(run.game, next.round, randomInt),
        finishedAt: next.done ? sql`clock_timestamp()` : null,
      })
      .where(eq(gameRuns.id, id))
      .returning();
    return publicTurn(saved);
  });
}

export async function leaders(game: Game) {
  return db
    .select({ alias: gameRuns.alias, score: gameRuns.score })
    .from(gameRuns)
    .where(
      and(
        eq(gameRuns.game, game),
        isNotNull(gameRuns.finishedAt),
        isNull(gameRuns.hiddenAt),
        gt(gameRuns.score, 0)
      )
    )
    .orderBy(desc(gameRuns.score), asc(gameRuns.finishedAt), asc(gameRuns.id))
    .limit(10);
}
