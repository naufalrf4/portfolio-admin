import type { Metadata } from 'next';
import Link from 'next/link';
import { Gamepad2, ChevronLeft, ChevronRight } from 'lucide-react';
import { games, rounds } from '@naufalrf/contracts/arcade';
import { PageHeader } from '@/components/layout/PageHeader';
import { PageWrapper } from '@/components/layout/PageWrapper';
import { Button } from '@/components/ui/button';
import { listGameLogs, type GameLogQuery } from '@/lib/api/handlers/game-logs.service';
import { cn } from '@/lib/utils';
import { formatDate, formatJakartaTime } from '@/lib/utils/date';
import { requireGameLogAccess } from './access';
import { VisibilityButton } from './VisibilityButton';

export const metadata: Metadata = { title: 'Game scores' };

function scoresUrl(game?: string, page = 1) {
  const params = new URLSearchParams();
  if (game) params.set('game', game);
  if (page > 1) params.set('page', String(page));
  return params.size ? `/logs/games?${params}` : '/logs/games';
}

function RunTime({ label, instant }: { label: string; instant: string }) {
  return (
    <div className="flex flex-wrap gap-x-2">
      <dt className="w-14">{label}</dt>
      <dd>
        <time dateTime={new Date(instant).toISOString()}>
          {formatDate(instant)} · {formatJakartaTime(instant)}
        </time>
      </dd>
    </div>
  );
}

export default async function GameLogsPage({
  searchParams,
}: {
  searchParams: Promise<GameLogQuery>;
}) {
  const { canModerate } = await requireGameLogAccess();
  const { game, page, hasNext, runs } = await listGameLogs(await searchParams);

  return (
    <PageWrapper>
      <PageHeader
        title="Game scores"
        back={{ href: '/logs', label: 'Application logs' }}
        icon={<Gamepad2 />}
        description={
          canModerate
            ? 'Hiding a result removes the player name and score from the public leaderboard. The run stays in this log.'
            : 'Demo mode is read-only. Only finished runs with a positive score can appear on the leaderboard.'
        }
      />

      <section aria-label="Game runs" className="@container space-y-4">
        <nav aria-label="Filter by game" className="grid grid-cols-2 gap-2 @xl:flex">
          {Object.entries({ '': 'All games', ...games }).map(([value, name]) => {
            const active = value === (game ?? '');
            return (
              <Link
                key={value}
                href={scoresUrl(value)}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'inline-flex min-h-11 items-center justify-center rounded-xl border px-2 text-center text-sm font-medium @xl:px-4',
                  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--teal)]',
                  active
                    ? 'border-transparent bg-[var(--teal)] text-on-accent'
                    : 'border-line-strong text-foreground hover:bg-[var(--bg-elevated)]'
                )}
              >
                {name}
              </Link>
            );
          })}
        </nav>

        <ol className="divide-y divide-border rounded-2xl border border-border bg-card empty:hidden">
          {runs.map((run) => (
            <li
              key={run.id}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-3 p-4 text-sm @4xl:grid-cols-[minmax(0,1fr)_8.5rem_17rem_11.5rem]"
            >
              <div>
                <p className="font-semibold text-foreground [overflow-wrap:anywhere]">
                  <bdi>{run.alias}</bdi>
                </p>
                <p className="text-[var(--text-secondary)]">{games[run.game]}</p>
              </div>
              <div className="text-right @4xl:text-left">
                <p className="font-semibold tabular-nums text-foreground">
                  {run.score.toLocaleString('en-US')} pts
                </p>
                <p className="text-xs text-[var(--text-secondary)]">
                  {run.status} · <span className="sr-only">Rounds played </span>
                  {run.round}/{rounds}
                </p>
              </div>
              <dl className="col-span-2 text-xs leading-5 tabular-nums text-[var(--text-secondary)] @4xl:col-span-1">
                <RunTime label="Started" instant={run.startedAt} />
                {run.finishedAt && <RunTime label="Finished" instant={run.finishedAt} />}
              </dl>
              <div className="col-span-2 flex items-center justify-between gap-2 @4xl:col-span-1">
                <span
                  role="status"
                  className={cn(
                    'text-sm font-medium',
                    run.visibility === 'Eligible'
                      ? 'text-[var(--teal)]'
                      : 'text-[var(--text-secondary)]'
                  )}
                >
                  <span className="sr-only">Leaderboard </span>
                  {run.visibility}
                </span>
                {canModerate && run.visibility !== 'Unranked' && (
                  <VisibilityButton
                    id={run.id}
                    alias={run.alias}
                    hidden={run.visibility === 'Hidden'}
                  />
                )}
              </div>
            </li>
          ))}
        </ol>
        {!runs.length && (
          <p className="py-6 text-center text-sm text-[var(--text-secondary)]">
            {page > 1 ? 'No more runs on this page.' : 'No runs recorded yet.'}
          </p>
        )}

        <nav aria-label="Game score pages" className="flex items-center justify-between gap-2">
          <Button asChild={page > 1} variant="ghost" disabled={page === 1} className="px-2">
            {page > 1 ? (
              <Link href={scoresUrl(game, page - 1)} rel="prev">
                <ChevronLeft aria-hidden="true" />
                Previous
              </Link>
            ) : (
              <span>Previous</span>
            )}
          </Button>
          <p className="text-sm text-[var(--text-secondary)]">Page {page}</p>
          <Button asChild={hasNext} variant="ghost" disabled={!hasNext} className="px-2">
            {hasNext ? (
              <Link href={scoresUrl(game, page + 1)} rel="next">
                Next
                <ChevronRight aria-hidden="true" />
              </Link>
            ) : (
              <span>Next</span>
            )}
          </Button>
        </nav>
      </section>
    </PageWrapper>
  );
}
