// Accounts, sessions, share links and password resets.
//
// Three rules hold this together:
//   1. Passwords are stored as scrypt hashes with a per-password salt, and
//      compared with a timing-safe equal.
//   2. Nothing here ever stores a token. Sessions, resets and share links all
//      keep a SHA-256 of the secret, so a leaked database read cannot be
//      replayed as a login.
//   3. These are the only functions permitted to query across orgs, because
//      finding a user by email necessarily happens before an org is known.
//      Everything else in the app goes through db.withOrg and is fenced in by
//      row level security. test/rls.test.ts proves that boundary holds.

import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import type { Db, Tx } from './db.ts';
import type { Role } from './rbac.ts';

const scrypt = promisify(scryptCb) as (p: string, s: Buffer, k: number) => Promise<Buffer>;

const KEYLEN = 64;
export const SESSION_DAYS = 30;
export const RESET_MINUTES = 60;
export const MIN_PASSWORD = 10;

// ---------------------------------------------------------------- passwords

export async function hashPassword(plain: string): Promise<string> {
  if (plain.length < MIN_PASSWORD) {
    throw new BadRequest(`a password needs at least ${MIN_PASSWORD} characters`);
  }
  const salt = randomBytes(16);
  const key = await scrypt(plain, salt, KEYLEN);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  const [scheme, saltHex, keyHex] = stored.split('$');
  if (scheme !== 'scrypt' || !saltHex || !keyHex) return false;
  const expected = Buffer.from(keyHex, 'hex');
  const actual = await scrypt(plain, Buffer.from(saltHex, 'hex'), expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

// ------------------------------------------------------------------ tokens

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// ------------------------------------------------------------------ errors

export class BadRequest extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'BadRequest';
  }
}

export class Unauthorized extends Error {
  readonly statusCode = 401;
  constructor(message = 'sign in to continue') {
    super(message);
    this.name = 'Unauthorized';
  }
}

// ------------------------------------------------------------------- types

export interface UserRow {
  id: number;
  org_id: number;
  email: string;
  name: string;
  role: 'owner' | 'crew';
  password_hash: string;
  disabled_at: string | null;
}

export interface Principal {
  role: Role;
  orgId: number;
  userId: number | null;
  name: string;
  /** set for a client, naming the single job their link is scoped to */
  jobId: number | null;
}

// ------------------------------------------------------------------ signup

export interface SignupInput {
  company: string;
  name: string;
  email: string;
  password: string;
}

/** Creates the org and its first owner as one unit, or neither. */
export async function signup(db: Db, input: SignupInput): Promise<UserRow> {
  const email = normalizeEmail(input.email);
  if (!email.includes('@')) throw new BadRequest('that does not look like an email address');
  if (!input.company.trim()) throw new BadRequest('the company needs a name');

  const hash = await hashPassword(input.password);

  const taken = await db.query('select 1 from app_user where lower(email) = $1', [email]);
  if (taken.length) throw new BadRequest('that email already has an account');

  return db.tx(async (t) => {
    const [org] = await t.query<{ id: number }>('insert into org (name) values ($1) returning id', [
      input.company.trim(),
    ]);
    if (!org) throw new Error('org insert returned nothing');
    const [user] = await t.query<UserRow>(
      `insert into app_user (org_id, email, name, role, password_hash)
       values ($1, $2, $3, 'owner', $4)
       returning id, org_id, email, name, role, password_hash, disabled_at`,
      [org.id, email, input.name.trim() || 'Owner', hash],
    );
    if (!user) throw new Error('user insert returned nothing');
    return user;
  });
}

/** An owner adds a crew member. The org comes from the caller, never the form. */
export async function addMember(
  db: Db,
  orgId: number,
  input: { name: string; email: string; password: string; role: 'owner' | 'crew' },
): Promise<UserRow> {
  const email = normalizeEmail(input.email);
  if (!email.includes('@')) throw new BadRequest('that does not look like an email address');
  const hash = await hashPassword(input.password);

  const taken = await db.query('select 1 from app_user where lower(email) = $1', [email]);
  if (taken.length) throw new BadRequest('that email already has an account');

  return db.withOrg(orgId, async (t) => {
    const [user] = await t.query<UserRow>(
      `insert into app_user (org_id, email, name, role, password_hash)
       values ($1, $2, $3, $4, $5)
       returning id, org_id, email, name, role, password_hash, disabled_at`,
      [orgId, email, input.name.trim() || 'Crew', input.role, hash],
    );
    if (!user) throw new Error('member insert returned nothing');
    return user;
  });
}

// ------------------------------------------------------------------- login

export async function login(db: Db, email: string, password: string): Promise<{ user: UserRow; token: string }> {
  const [user] = await db.query<UserRow>(
    `select id, org_id, email, name, role, password_hash, disabled_at
       from app_user where lower(email) = $1`,
    [normalizeEmail(email)],
  );

  // Hash regardless of whether the row exists, so a missing account and a wrong
  // password take the same time and cannot be told apart from outside.
  const stored = user?.password_hash ?? (await placeholderHash());
  const ok = await verifyPassword(password, stored);

  if (!user || !ok || user.disabled_at) throw new Unauthorized('that email and password do not match');

  const token = newToken();
  await db.query(
    `insert into session (user_id, token_hash, expires_at)
     values ($1, $2, now() + ($3 || ' days')::interval)`,
    [user.id, hashToken(token), String(SESSION_DAYS)],
  );
  return { user, token };
}

let placeholder: string | null = null;
async function placeholderHash(): Promise<string> {
  placeholder ??= await hashPassword('x'.repeat(MIN_PASSWORD));
  return placeholder;
}

export async function sessionPrincipal(db: Db, token: string | undefined): Promise<Principal | null> {
  if (!token) return null;
  const [row] = await db.query<{ id: number; org_id: number; name: string; role: 'owner' | 'crew' }>(
    `select u.id, u.org_id, u.name, u.role
       from session s join app_user u on u.id = s.user_id
      where s.token_hash = $1
        and s.revoked_at is null
        and s.expires_at > now()
        and u.disabled_at is null`,
    [hashToken(token)],
  );
  if (!row) return null;
  return { role: row.role, orgId: row.org_id, userId: row.id, name: row.name, jobId: null };
}

export async function logout(db: Db, token: string | undefined): Promise<void> {
  if (!token) return;
  await db.query('update session set revoked_at = now() where token_hash = $1 and revoked_at is null', [
    hashToken(token),
  ]);
}

// ------------------------------------------------------------- share links

export async function createShareLink(
  db: Db,
  orgId: number,
  opts: { jobId?: number | null; label?: string; days?: number | null },
): Promise<string> {
  const token = newToken();
  await db.withOrg(orgId, async (t) => {
    await t.query(
      `insert into share_link (org_id, job_id, token_hash, label, expires_at)
       values ($1, $2, $3, $4, case when $5::text is null then null
                                    else now() + ($5 || ' days')::interval end)`,
      [orgId, opts.jobId ?? null, hashToken(token), opts.label ?? '', opts.days ? String(opts.days) : null],
    );
  });
  return token;
}

export async function sharePrincipal(db: Db, token: string | undefined): Promise<Principal | null> {
  if (!token) return null;
  const [row] = await db.query<{ org_id: number; job_id: number | null; label: string }>(
    `select org_id, job_id, label from share_link
      where token_hash = $1
        and revoked_at is null
        and (expires_at is null or expires_at > now())`,
    [hashToken(token)],
  );
  if (!row) return null;
  return { role: 'client', orgId: row.org_id, userId: null, name: row.label || 'Client', jobId: row.job_id };
}

export async function revokeShareLink(db: Db, orgId: number, id: number): Promise<void> {
  await db.withOrg(orgId, async (t) => {
    await t.query('update share_link set revoked_at = now() where id = $1 and revoked_at is null', [id]);
  });
}

// ---------------------------------------------------------- password reset

/** Returns the token to email. Silent when the address is unknown, so the
 *  form cannot be used to find out who has an account. */
export async function startPasswordReset(db: Db, email: string): Promise<string | null> {
  const [user] = await db.query<{ id: number }>('select id from app_user where lower(email) = $1', [
    normalizeEmail(email),
  ]);
  if (!user) return null;
  const token = newToken();
  await db.query(
    `insert into password_reset (user_id, token_hash, expires_at)
     values ($1, $2, now() + ($3 || ' minutes')::interval)`,
    [user.id, hashToken(token), String(RESET_MINUTES)],
  );
  return token;
}

export async function finishPasswordReset(db: Db, token: string, password: string): Promise<void> {
  const hash = await hashPassword(password);
  await db.tx(async (t) => {
    const [row] = await t.query<{ id: number; user_id: number }>(
      `select id, user_id from password_reset
        where token_hash = $1 and used_at is null and expires_at > now()`,
      [hashToken(token)],
    );
    if (!row) throw new BadRequest('that reset link has expired or has already been used');
    await t.query('update password_reset set used_at = now() where id = $1', [row.id]);
    await t.query('update app_user set password_hash = $1 where id = $2', [hash, row.user_id]);
    // Changing the password ends every other session, which is the whole point
    // of resetting it when you think somebody else has been in.
    await t.query('update session set revoked_at = now() where user_id = $1 and revoked_at is null', [row.user_id]);
  });
}

function normalizeEmail(email: string): string {
  return String(email ?? '').trim().toLowerCase();
}

export type { Tx };
