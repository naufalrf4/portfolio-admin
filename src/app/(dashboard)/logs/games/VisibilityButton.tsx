'use client';

import { useActionState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { changeGameVisibility } from './actions';

export function VisibilityButton({
  id,
  alias,
  hidden,
}: {
  id: string;
  alias: string;
  hidden: boolean;
}) {
  const [error, submit, pending] = useActionState(changeGameVisibility.bind(null, id, !hidden), '');
  const label = hidden ? 'Restore' : 'Hide';
  const Icon = hidden ? Eye : EyeOff;

  return (
    <form action={submit} className="max-w-40 text-right">
      <Button
        type="submit"
        variant="outline"
        disabled={pending}
        className="min-w-26 rounded-xl px-3"
        aria-label={`${label} leaderboard result for ${alias}`}
      >
        <Icon aria-hidden="true" />
        {pending ? 'Saving' : label}
      </Button>
      {error && (
        <p role="alert" className="mt-1 text-xs text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}
