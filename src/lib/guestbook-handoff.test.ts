import { createHash, randomBytes } from 'node:crypto';
import { expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';

// Explicit opt-in for a local migrated test database. Do not touch the configured application DB.
const isolated =
  process.env.DATABASE_URL === 'postgres:///guestbook_test' &&
  process.env.PGHOST?.startsWith('/') &&
  process.env.GUESTBOOK_DB_TEST === '1';

test.skipIf(!isolated)(
  'code redemption is bound, short-lived and atomic across PostgreSQL connections',
  async () => {
    const { db } = await import('./db');
    const { users, verificationTokens: tokens } = await import('./db/schema');
    const { issueGuestbookCode, exchangeGuestbookCode } = await import('./guestbook-handoff');
    const { verifyGuestbookToken } = await import('./guestbook-token');
    const [target] = await db.execute(
      sql`select inet_server_addr() is null and current_database() = 'guestbook_test' as local`
    );
    expect(target.local).toBe(true);
    const random = () => randomBytes(32).toString('base64url');
    const id = random(),
      state = random(),
      verifier = random();
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const identifier = 'guestbook:3d:' + id;
    const publicId = 'guestbook:public:' + id;
    const publicState = 'guestbook:public:state';
    const stateMarker = createHash('sha256')
      .update(publicState + '.' + state)
      .digest('base64url');
    const issue = () => issueGuestbookCode('3d-astro', id, challenge, state);
    const exchange = (code: string) => exchangeGuestbookCode('3d-astro', code, verifier, state);
    const row = () => db.select().from(tokens).where(eq(tokens.identifier, identifier));
    const remove = () => db.delete(users).where(eq(users.id, id));
    const unrelated = random();
    try {
      await db.insert(users).values({
        id,
        email: id + '@example.invalid',
        name: 'Fixture',
        updatedAt: new Date().toISOString(),
      });
      await db
        .insert(tokens)
        .values({ identifier: unrelated, token: unrelated, expires: new Date(0).toISOString() });
      const code = await issue();
      const publicCode = await issueGuestbookCode('public-astro', id, challenge, state);
      expect(await exchangeGuestbookCode('public-astro', code, verifier, state)).toBeNull();
      expect(await exchange(publicCode)).toBeNull();
      const publicResults = await Promise.all(
        Array.from({ length: 12 }, () =>
          exchangeGuestbookCode('public-astro', publicCode, verifier, state)
        )
      );
      const [granted, duplicate] = publicResults.filter(Boolean);
      expect(granted).toBeTruthy();
      expect(duplicate).toBeUndefined();
      expect((await verifyGuestbookToken(granted!.token, 'public-astro'))?.sub).toBe(id);
      expect(await verifyGuestbookToken(granted!.token, '3d-astro')).toBeNull();
      expect(granted!.expiresAt - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(3600);
      await expect(issueGuestbookCode('public-astro', id, challenge, state)).rejects.toThrow();
      const [saved] = await row();
      expect(saved.token).not.toContain(code);
      expect(saved.token).not.toContain(verifier);
      expect(Date.parse(saved.expires) - Date.now()).toBeLessThanOrEqual(90000);
      expect(await exchangeGuestbookCode('3d-astro', code, random(), state)).toBeNull();
      expect(await exchangeGuestbookCode('3d-astro', code, verifier, random())).toBeNull();
      const attempts = await Promise.all(Array.from({ length: 12 }, () => exchange(code)));
      const successes = attempts.filter((result) => result !== null);
      expect(successes).toHaveLength(1);
      const identity = await verifyGuestbookToken(successes[0]!.token, '3d-astro');
      expect(identity?.sub).toBe(id);
      expect(identity?.name).toBe('Fixture');
      expect(await verifyGuestbookToken(successes[0]!.token, 'public-astro')).toBeNull();
      expect(await exchange(code)).toBeNull();
      const old = await issue();
      await db
        .update(tokens)
        .set({ expires: new Date(0).toISOString() })
        .where(eq(tokens.identifier, identifier));
      expect(await exchange(old)).toBeNull();
      const gone = await issue();
      expect(await row()).toHaveLength(1);
      await remove();
      expect(await exchange(gone)).toBeNull();
      expect(await db.select().from(tokens).where(eq(tokens.identifier, unrelated))).toHaveLength(
        1
      );
    } finally {
      await db.delete(tokens).where(eq(tokens.identifier, publicId));
      await db.delete(tokens).where(eq(tokens.token, stateMarker));
      await db.delete(tokens).where(eq(tokens.identifier, identifier));
      await db.delete(tokens).where(eq(tokens.identifier, unrelated));
      await remove();
    }
  }
);
