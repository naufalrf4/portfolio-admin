'use server';

import { revalidatePath } from 'next/cache';
import { setGameVisibility } from '@/lib/api/handlers/game-logs.service';
import { requireGameLogAccess } from './access';

export async function changeGameVisibility(id: string, hidden: boolean) {
  const { canModerate } = await requireGameLogAccess();
  if (!canModerate) return 'Demo mode is read-only.';

  let changed;
  try {
    changed = await setGameVisibility({ id, hidden });
  } catch {
    return 'Could not update the leaderboard. Try again.';
  }
  revalidatePath('/logs/games');
  return changed ? '' : 'This result changed. Check its current visibility.';
}
