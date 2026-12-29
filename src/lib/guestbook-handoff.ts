import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, like, lte } from 'drizzle-orm';
import { db } from '@/lib/db';
import { users, verificationTokens } from '@/lib/db/schema';
import { createGuestbookToken } from '@/lib/guestbook-token';

const namespace = 'guestbook:3d:';
const inScope = like(verificationTokens.identifier, namespace + '%');
const digest = (value: string) => createHash('sha256').update(value).digest('base64url');

// Store a digest bound to the PKCE challenge and browser state. Neither the
// callback code alone nor a wrong verifier can consume the legitimate grant.
function lookup(code: string, challenge: string, state: string) {
  return digest([namespace, code, challenge, state].join('.'));
}

export async function issueGuestbookCode(userId: string, challenge: string, state: string) {
  const code = randomBytes(32).toString('base64url');
  const now = Date.now();
  await db
    .delete(verificationTokens)
    .where(and(inScope, lte(verificationTokens.expires, new Date(now).toISOString())));
  await db.insert(verificationTokens).values({
    identifier: namespace + userId,
    token: lookup(code, challenge, state),
    expires: new Date(now + 90_000).toISOString(),
  });
  return code;
}

export async function exchangeGuestbookCode(code: string, verifier: string, state: string) {
  // DELETE RETURNING is the one-use boundary, including across concurrent replicas.
  const [claim] = await db
    .delete(verificationTokens)
    .where(
      and(
        inScope,
        eq(verificationTokens.token, lookup(code, digest(verifier), state)),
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
  return createGuestbookToken(user);
}
