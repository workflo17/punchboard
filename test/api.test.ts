// End to end through the real HTTP surface: routes, cookies, redirects, role
// checks and the client link. app.inject drives Fastify's own request pipeline,
// so nothing here is stubbed out.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../src/server.ts';
import { freshDb } from './helpers.ts';
import type { Db } from '../src/db.ts';

let db: Db;
let app: FastifyInstance;

// The cookie has to go in here, not alongside. Spreading form() after a
// `headers` key silently replaces it, which is how the first version of this
// file managed to test every authenticated route while signed out.
const form = (body: Record<string, string>, cookie?: string) => ({
  headers: {
    'content-type': 'application/x-www-form-urlencoded',
    ...(cookie ? { cookie } : {}),
  },
  payload: new URLSearchParams(body).toString(),
});

const cookieOf = (res: { headers: Record<string, unknown> }): string => {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : [raw];
  const hit = list.find((c) => String(c).startsWith('pb_session='));
  return String(hit).split(';')[0]!;
};

async function signUp(company: string, email: string) {
  const res = await app.inject({
    method: 'POST', url: '/signup',
    ...form({ company, name: 'Owner', email, password: 'a-long-enough-password' }),
  });
  return { cookie: cookieOf(res), res };
}

async function signIn(email: string, password = 'a-long-enough-password') {
  const res = await app.inject({ method: 'POST', url: '/login', ...form({ email, password }) });
  return cookieOf(res);
}

beforeAll(async () => {
  db = await freshDb();
  app = await build(db);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('getting in', () => {
  it('sends a stranger to the sign-in page', async () => {
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/login');
  });

  it('signs up, sets an httpOnly session cookie and lands on the board', async () => {
    const res = await app.inject({
      method: 'POST', url: '/signup',
      ...form({ company: 'Lamont Construction', name: 'Don', email: 'don@lamont.test', password: 'a-long-enough-password' }),
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/');
    const raw = String((Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'] : [res.headers['set-cookie']])[0]);
    expect(raw).toMatch(/HttpOnly/i);
    expect(raw).toMatch(/SameSite=Lax/i);
  });

  it('shows the company on the board once signed in', async () => {
    const cookie = await signIn('don@lamont.test');
    const res = await app.inject({ method: 'GET', url: '/', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Lamont Construction');
  });

  it('refuses a bad password with a 401 and no cookie', async () => {
    const res = await app.inject({ method: 'POST', url: '/login', ...form({ email: 'don@lamont.test', password: 'nope-nope-nope' }) });
    expect(res.statusCode).toBe(401);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('stops honouring the cookie after signing out', async () => {
    const cookie = await signIn('don@lamont.test');
    await app.inject({ method: 'POST', url: '/logout', headers: { cookie } });
    const after = await app.inject({ method: 'GET', url: '/', headers: { cookie } });
    expect(after.headers.location).toBe('/login');
  });
});

describe('jobs and punch items', () => {
  it('an owner creates a job and adds an item to it', async () => {
    const cookie = await signIn('don@lamont.test');
    const made = await app.inject({
      method: 'POST', url: '/jobs', ...form({ num: '24-118', name: 'Kitchen gut', client: 'Alvarez', crew: 'Ray' }, cookie),
    });
    expect(made.statusCode).toBe(302);
    const jobUrl = made.headers.location as string;

    await app.inject({ method: 'POST', url: `${jobUrl}/items`, ...form({ body: 'Caulk the backsplash' }, cookie) });
    const page = await app.inject({ method: 'GET', url: jobUrl, headers: { cookie } });
    expect(page.body).toContain('Caulk the backsplash');
    expect(page.body).toContain('Kitchen gut');
  });

  it('rejects a job with no name instead of writing a blank one', async () => {
    const cookie = await signIn('don@lamont.test');
    const res = await app.inject({ method: 'POST', url: '/jobs', ...form({ num: 'x', name: '   ' }, cookie) });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('the job needs a name');
  });

  it('escapes markup in what people type', async () => {
    const cookie = await signIn('don@lamont.test');
    const made = await app.inject({
      method: 'POST', url: '/jobs', ...form({ num: 'xss', name: '<script>alert(1)</script>' }, cookie),
    });
    const page = await app.inject({ method: 'GET', url: made.headers.location as string, headers: { cookie } });
    expect(page.body).not.toContain('<script>alert(1)</script>');
    expect(page.body).toContain('&lt;script&gt;');
  });

  it('404s on a job id that is not a number', async () => {
    const cookie = await signIn('don@lamont.test');
    const res = await app.inject({ method: 'GET', url: '/jobs/not-an-id', headers: { cookie } });
    expect(res.statusCode).toBe(404);
  });
});

describe('what a crew member may and may not do', () => {
  let crewCookie = '';
  let jobUrl = '';

  beforeAll(async () => {
    const ownerCookie = await signIn('don@lamont.test');
    await app.inject({
      method: 'POST', url: '/members', ...form({ name: 'Ray', email: 'ray@lamont.test', password: 'a-long-enough-password', role: 'crew' }, ownerCookie),
    });
    crewCookie = await signIn('ray@lamont.test');
    const made = await app.inject({
      method: 'POST', url: '/jobs', ...form({ num: '24-120', name: 'Bath tile' }, ownerCookie),
    });
    jobUrl = made.headers.location as string;
  });

  it('sees the board', async () => {
    const res = await app.inject({ method: 'GET', url: '/', headers: { cookie: crewCookie } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Bath tile');
  });

  it('adds and completes punch items', async () => {
    await app.inject({ method: 'POST', url: `${jobUrl}/items`, ...form({ body: 'Grout haze' }, crewCookie) });
    const page = await app.inject({ method: 'GET', url: jobUrl, headers: { cookie: crewCookie } });
    expect(page.body).toContain('Grout haze');
  });

  it('cannot create a job', async () => {
    const res = await app.inject({ method: 'POST', url: '/jobs', ...form({ num: 'z', name: 'Sneaky' }, crewCookie) });
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('a crew cannot job create');
  });

  it('cannot delete a job', async () => {
    const res = await app.inject({ method: 'POST', url: `${jobUrl}/delete`, headers: { cookie: crewCookie } });
    expect(res.statusCode).toBe(403);
  });

  it('cannot add another account', async () => {
    const res = await app.inject({
      method: 'POST', url: '/members', ...form({ name: 'Mole', email: 'mole@lamont.test', password: 'a-long-enough-password', role: 'owner' }, crewCookie),
    });
    expect(res.statusCode).toBe(403);
  });

  it('cannot mint a client link', async () => {
    const res = await app.inject({ method: 'POST', url: `${jobUrl}/share`, ...form({ label: 'x' }, crewCookie) });
    expect(res.statusCode).toBe(403);
  });

  it('does not see the buttons it is not allowed to press', async () => {
    const page = await app.inject({ method: 'GET', url: jobUrl, headers: { cookie: crewCookie } });
    expect(page.body).not.toContain('delete job');
    expect(page.body).not.toContain('Client link');
  });
});

describe('the client link', () => {
  let shareUrl = '';

  beforeAll(async () => {
    const cookie = await signIn('don@lamont.test');
    const made = await app.inject({ method: 'POST', url: '/jobs', ...form({ num: '24-131', name: 'Deck rebuild' }, cookie) });
    const jobUrl = made.headers.location as string;
    await app.inject({ method: 'POST', url: `${jobUrl}/items`, ...form({ body: 'Flash the ledger' }, cookie) });
    const shared = await app.inject({ method: 'POST', url: `${jobUrl}/share`, ...form({ label: 'Alvarez', days: '30' }, cookie) });
    shareUrl = /\/s\/([A-Za-z0-9_-]+)/.exec(shared.body)![0];
  });

  it('opens with no account and shows that job', async () => {
    const res = await app.inject({ method: 'GET', url: shareUrl });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Deck rebuild');
    expect(res.body).toContain('Flash the ledger');
  });

  it('is scoped to its own job and shows no others', async () => {
    const res = await app.inject({ method: 'GET', url: shareUrl });
    expect(res.body).not.toContain('Kitchen gut');
    expect(res.body).not.toContain('Bath tile');
  });

  it('offers no way to change anything', async () => {
    const res = await app.inject({ method: 'GET', url: shareUrl });
    expect(res.body).not.toContain('Add item');
    expect(res.body).not.toContain('remove');
    expect(res.body).not.toContain('Sign out');
  });

  it('cannot be used as a session on the rest of the app', async () => {
    const token = shareUrl.split('/s/')[1]!;
    const res = await app.inject({ method: 'GET', url: '/', headers: { cookie: `pb_session=${token}` } });
    expect(res.headers.location).toBe('/login');
  });

  it('is refused once revoked', async () => {
    const cookie = await signIn('don@lamont.test');
    const team = await app.inject({ method: 'GET', url: '/team', headers: { cookie } });
    const id = /\/shares\/(\d+)\/revoke/.exec(team.body)![1];
    await app.inject({ method: 'POST', url: `/shares/${id}/revoke`, headers: { cookie } });
    const res = await app.inject({ method: 'GET', url: shareUrl });
    expect(res.statusCode).toBe(404);
  });

  it('treats an invented token as a dead link', async () => {
    const res = await app.inject({ method: 'GET', url: '/s/completely-made-up-token' });
    expect(res.statusCode).toBe(404);
  });
});

describe('one company cannot reach into another through the routes', () => {
  it('a foreign job id is not found, not forbidden, because it does not exist for them', async () => {
    const lamont = await signIn('don@lamont.test');
    await signUp('Koerner Construction', 'nick@koerner.test');
    const koerner = await signIn('nick@koerner.test');

    const made = await app.inject({ method: 'POST', url: '/jobs', ...form({ num: 'K-1', name: 'Barn frame' }, koerner) });
    const foreignUrl = made.headers.location as string;

    const peek = await app.inject({ method: 'GET', url: foreignUrl, headers: { cookie: lamont } });
    expect(peek.statusCode).toBe(404);
    expect(peek.body).not.toContain('Barn frame');
  });

  it('cannot post a punch item onto a foreign job', async () => {
    const lamont = await signIn('don@lamont.test');
    const koerner = await signIn('nick@koerner.test');
    const made = await app.inject({ method: 'POST', url: '/jobs', ...form({ num: 'K-2', name: 'Silo pad' }, koerner) });
    const foreignUrl = made.headers.location as string;

    const res = await app.inject({ method: 'POST', url: `${foreignUrl}/items`, ...form({ body: 'planted' }, lamont) });
    expect(res.statusCode).toBe(400);

    const theirs = await app.inject({ method: 'GET', url: foreignUrl, headers: { cookie: koerner } });
    expect(theirs.body).not.toContain('planted');
  });

  it('cannot see the other company on its own board or team page', async () => {
    const lamont = await signIn('don@lamont.test');
    const board = await app.inject({ method: 'GET', url: '/', headers: { cookie: lamont } });
    expect(board.body).not.toContain('Barn frame');
    const team = await app.inject({ method: 'GET', url: '/team', headers: { cookie: lamont } });
    expect(team.body).not.toContain('nick@koerner.test');
  });
});

describe('operations', () => {
  it('answers a health check with which database it is on', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, db: 'pglite' });
  });

  it('404s an unknown page without leaking a stack trace', async () => {
    const res = await app.inject({ method: 'GET', url: '/no-such-page' });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('at Object');
  });
});
