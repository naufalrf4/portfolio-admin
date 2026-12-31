import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, like, lte } from 'drizzle-orm';
import { db } from '@/lib/db';
import { users, verificationTokens } from '@/lib/db/schema';
import { createGuestbookToken, type GuestbookAudience } from '@/lib/guestbook-token';

const namespaces = { '3d-astro': 'guestbook:3d:', 'public-astro': 'guestbook:public:' };
const digest = (value: string) => createHash('sha256').update(value).digest('base64url');

function lookup(namespace: string, code: string, challenge: string, state: string) {
  return digest([namespace, code, challenge, state].join('.'));
}

export async function issueGuestbookCode(
  audience: GuestbookAudience,
  userId: string,
  challenge: string,
  state: string
) {
  const namespace = namespaces[audience];
  const code = randomBytes(32).toString('base64url');
  const now = Date.now();
  await db
    .delete(verificationTokens)
    .where(
      and(
        like(verificationTokens.identifier, namespace + '%'),
        lte(verificationTokens.expires, new Date(now).toISOString())
      )
    );
  const grants = [
    {
      identifier: namespace + userId,
      token: lookup(namespace, code, challenge, state),
      expires: new Date(now + 90_000).toISOString(),
    },
  ];
  if (audience === 'public-astro') {
    // One INSERT reserves the state through the browser flow's lifetime, even after redemption.
    grants.push({
      identifier: namespace + 'state',
      token: digest(namespace + 'state.' + state),
      expires: new Date(now + 600_000).toISOString(),
    });
  }
  await db.insert(verificationTokens).values(grants);
  return code;
}

export async function exchangeGuestbookCode(
  audience: GuestbookAudience,
  code: string,
  verifier: string,
  state: string
) {
  const namespace = namespaces[audience];
  // DELETE RETURNING is the one-use boundary, including across concurrent replicas.
  const [claim] = await db
    .delete(verificationTokens)
    .where(
      and(
        like(verificationTokens.identifier, namespace + '%'),
        eq(verificationTokens.token, lookup(namespace, code, digest(verifier), state)),
        gt(verificationTokens.expires, new Date().toISOString())
      )
    )
    .returning({ identifier: verificationTokens.identifier });
  if (!claim) return null;

  const [user] = await db
    .select({ userId: users.id, email: users.email, name: users.name, image: users.image })
    .from(users)
    .where(eq(users.id, claim.identifier.slice(namespace.length)))
    .limit(1);
  if (!user) return null;
  return createGuestbookToken({ ...user, audience });
}
