import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { freshDb } from './helpers.ts';
import type { Db } from '../src/db.ts';
import {
  hashPassword,
  verifyPassword,
  hashToken,
  newToken,
  signup,
  login,
  logout,
  sessionPrincipal,
  createShareLink,
  sharePrincipal,
  revokeShareLink,
  startPasswordReset,
  finishPasswordReset,
  BadRequest,
  Unauthorized,
  MIN_PASSWORD,
} from '../src/auth.ts';

let db: Db;
beforeAll(async () => {
  db = await freshDb();
});
afterAll(async () => {
  await db.close();
});

const PW = 'a-long-enough-password';

describe('password hashing', () => {
  it('never stores the password', async () => {
    const hash = await hashPassword(PW);
    expect(hash).not.toContain(PW);
    expect(hash.startsWith('scrypt$')).toBe(true);
  });

  it('salts, so the same password hashes differently every time', async () => {
    expect(await hashPassword(PW)).not.toBe(await hashPassword(PW));
  });

  it('accepts the right password and rejects a near miss', async () => {
    const hash = await hashPassword(PW);
    expect(await verifyPassword(PW, hash)).toBe(true);
    expect(await verifyPassword(PW + ' ', hash)).toBe(false);
    expect(await verifyPassword('', hash)).toBe(false);
  });

  it('refuses a short password rather than storing a weak one', async () => {
    await expect(hashPassword('x'.repeat(MIN_PASSWORD - 1))).rejects.toThrow(BadRequest);
  });

  it('returns false instead of throwing on a corrupt stored hash', async () => {
    expect(await verifyPassword(PW, 'not-a-hash')).toBe(false);
    expect(await verifyPassword(PW, 'bcrypt$aa$bb')).toBe(false);
  });
});

describe('tokens', () => {
  it('are long, url safe and unique', () => {
    const a = newToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(a).not.toBe(newToken());
  });

  it('hash deterministically, and the hash is not the token', () => {
    const t = newToken();
    expect(hashToken(t)).toBe(hashToken(t));
    expect(hashToken(t)).not.toBe(t);
  });
});

describe('signup and login', () => {
  it('creates an org whose first user is its owner', async () => {
    const user = await signup(db, { company: 'Ridge Builders', name: 'Sam', email: 'sam@ridge.test', password: PW });
    expect(user.role).toBe('owner');
    expect(user.org_id).toBeGreaterThan(0);
  });

  it('refuses a duplicate email regardless of case', async () => {
    await expect(
      signup(db, { company: 'Other', name: 'Sam', email: 'SAM@ridge.test', password: PW }),
    ).rejects.toThrow(BadRequest);
  });

  it('leaves no org behind when the user insert fails', async () => {
    const before = await db.query<{ n: string }>('select count(*) as n from org');
    await expect(
      signup(db, { company: 'Doomed', name: 'x', email: 'not-an-email', password: PW }),
    ).rejects.toThrow(BadRequest);
    const after = await db.query<{ n: string }>('select count(*) as n from org');
    expect(after[0]?.n).toBe(before[0]?.n);
  });

  it('logs in, ignoring case and surrounding space in the email', async () => {
    const { user, token } = await login(db, '  SAM@RIDGE.TEST ', PW);
    expect(user.email).toBe('sam@ridge.test');
    expect(await sessionPrincipal(db, token)).toMatchObject({ role: 'owner', userId: user.id });
  });

  it('gives the same error for a wrong password and an unknown account', async () => {
    const wrong: unknown = await login(db, 'sam@ridge.test', 'wrong-password-here').catch((e: unknown) => e);
    const missing: unknown = await login(db, 'nobody@ridge.test', PW).catch((e: unknown) => e);
    expect(wrong).toBeInstanceOf(Unauthorized);
    expect(missing).toBeInstanceOf(Unauthorized);
    expect((wrong as Error).message).toBe((missing as Error).message);
  });

  it('stores a hash of the session token, not the token', async () => {
    const { token } = await login(db, 'sam@ridge.test', PW);
    const rows = await db.query('select 1 from session where token_hash = $1', [token]);
    expect(rows).toEqual([]);
    expect(await db.query('select 1 from session where token_hash = $1', [hashToken(token)])).toHaveLength(1);
  });

  it('treats an unknown or empty token as nobody', async () => {
    expect(await sessionPrincipal(db, undefined)).toBeNull();
    expect(await sessionPrincipal(db, newToken())).toBeNull();
  });

  it('stops accepting a token after logout', async () => {
    const { token } = await login(db, 'sam@ridge.test', PW);
    expect(await sessionPrincipal(db, token)).not.toBeNull();
    await logout(db, token);
    expect(await sessionPrincipal(db, token)).toBeNull();
  });

  it('rejects a session whose expiry has passed', async () => {
    const { token } = await login(db, 'sam@ridge.test', PW);
    await db.query(`update session set expires_at = now() - interval '1 second' where token_hash = $1`, [
      hashToken(token),
    ]);
    expect(await sessionPrincipal(db, token)).toBeNull();
  });

  it('locks out a disabled user even with a live session', async () => {
    const { user, token } = await login(db, 'sam@ridge.test', PW);
    await db.query('update app_user set disabled_at = now() where id = $1', [user.id]);
    expect(await sessionPrincipal(db, token)).toBeNull();
    await expect(login(db, 'sam@ridge.test', PW)).rejects.toThrow(Unauthorized);
    await db.query('update app_user set disabled_at = null where id = $1', [user.id]);
  });
});

describe('share links', () => {
  it('reads as a client scoped to one job', async () => {
    const owner = await signup(db, { company: 'Vale', name: 'V', email: 'v@vale.test', password: PW });
    const [job] = await db.withOrg(owner.org_id, (t) =>
      t.query<{ id: number }>(`insert into job (org_id, num, name) values ($1,'1','J') returning id`, [owner.org_id]),
    );
    const token = await createShareLink(db, owner.org_id, { jobId: job!.id, label: 'Alvarez', days: 14 });

    const who = await sharePrincipal(db, token);
    expect(who).toMatchObject({ role: 'client', orgId: owner.org_id, jobId: job!.id, userId: null });
  });

  it('stops working once revoked', async () => {
    const owner = await signup(db, { company: 'Crest', name: 'C', email: 'c@crest.test', password: PW });
    const token = await createShareLink(db, owner.org_id, { label: 'whole board', days: null });
    const [link] = await db.withOrg(owner.org_id, (t) => t.query<{ id: number }>('select id from share_link'));

    expect(await sharePrincipal(db, token)).not.toBeNull();
    await revokeShareLink(db, owner.org_id, link!.id);
    expect(await sharePrincipal(db, token)).toBeNull();
  });

  it('stops working once expired', async () => {
    const owner = await signup(db, { company: 'Bell', name: 'B', email: 'b@bell.test', password: PW });
    const token = await createShareLink(db, owner.org_id, { days: 1 });
    await db.query(`update share_link set expires_at = now() - interval '1 day' where token_hash = $1`, [
      hashToken(token),
    ]);
    expect(await sharePrincipal(db, token)).toBeNull();
  });

  it('is not a session, and a session is not a share link', async () => {
    const { token } = await login(db, 'sam@ridge.test', PW);
    expect(await sharePrincipal(db, token)).toBeNull();
    const share = await createShareLink(db, 1, {});
    expect(await sessionPrincipal(db, share)).toBeNull();
  });
});

describe('password reset', () => {
  it('says nothing about whether an address has an account', async () => {
    expect(await startPasswordReset(db, 'stranger@nowhere.test')).toBeNull();
    expect(await startPasswordReset(db, 'sam@ridge.test')).toBeTypeOf('string');
  });

  it('changes the password and signs every other device out', async () => {
    const first = await login(db, 'sam@ridge.test', PW);
    const second = await login(db, 'sam@ridge.test', PW);
    const token = await startPasswordReset(db, 'sam@ridge.test');

    await finishPasswordReset(db, token!, 'a-brand-new-password');

    expect(await sessionPrincipal(db, first.token)).toBeNull();
    expect(await sessionPrincipal(db, second.token)).toBeNull();
    await expect(login(db, 'sam@ridge.test', PW)).rejects.toThrow(Unauthorized);
    await expect(login(db, 'sam@ridge.test', 'a-brand-new-password')).resolves.toBeTruthy();
  });

  it('refuses a token that has already been spent', async () => {
    const token = await startPasswordReset(db, 'sam@ridge.test');
    await finishPasswordReset(db, token!, 'yet-another-password');
    await expect(finishPasswordReset(db, token!, 'third-password-here')).rejects.toThrow(BadRequest);
  });

  it('refuses an expired token', async () => {
    const token = await startPasswordReset(db, 'sam@ridge.test');
    await db.query(`update password_reset set expires_at = now() - interval '1 minute' where token_hash = $1`, [
      hashToken(token!),
    ]);
    await expect(finishPasswordReset(db, token!, 'expired-attempt-pw')).rejects.toThrow(BadRequest);
  });

  it('refuses a token nobody issued', async () => {
    await expect(finishPasswordReset(db, newToken(), 'made-up-token-pw')).rejects.toThrow(BadRequest);
  });
});
