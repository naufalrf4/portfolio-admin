import postgres from 'postgres';

export async function retryDeadEvent(sql: postgres.Sql, id: string, kind: string) {
  const rows = await sql`
    UPDATE public.integration_outbox
    SET status = 'pending', attempts = 0, next_attempt_at = now(),
        lease_token = NULL, lease_expires_at = NULL
    WHERE id = ${id} AND event_type = ${kind} AND payload->>'kind' = ${kind}
      AND status = 'dead' AND sent_at IS NULL
    RETURNING id
  `;
  return rows.length === 1;
}

if (import.meta.main) {
  const [kind, id, flag, ...extra] = process.argv.slice(2);
  const url = process.env.DATABASE_URL;
  if (!url || !id || !['email', 'rag', 'booking-calendar'].includes(kind) ||
      extra.length || (kind === 'email' ? flag !== '--allow-duplicate-email' : flag !== undefined)) {
    throw new Error('Set DATABASE_URL and run db:retry-event <kind> <event-id> [--allow-duplicate-email for email only]');
  }
  const sql = postgres(url, { max: 1 });
  try {
    if (!await retryDeadEvent(sql, id, kind)) {
      throw new Error('No matching dead event. Check the ID, kind and delivery state.');
    }
    console.log('One dead event requeued with its original payload and idempotency key.');
  } finally {
    await sql.end();
  }
}
