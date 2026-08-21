import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import { connect, type Db } from './db.ts';
import { migrate } from './migrate.ts';
import * as store from './store.ts';
import * as views from './views.ts';
import { require_, type Action } from './rbac.ts';
import {
  signup, login, logout, sessionPrincipal, sharePrincipal, addMember,
  createShareLink, revokeShareLink, startPasswordReset, finishPasswordReset,
  SESSION_DAYS, type Principal,
} from './auth.ts';

const COOKIE = 'pb_session';

declare module 'fastify' {
  interface FastifyRequest {
    who: Principal | null;
    db: Db;
  }
}

const today = (): string => new Date().toISOString().slice(0, 10);
const num = (v: unknown): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw Object.assign(new Error('not found'), { statusCode: 404 });
  return n;
};

export async function build(db: Db): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024 });
  await app.register(cookie);
  await app.register(formbody);

  // Who is asking. A session cookie makes an owner or a crew member; a share
  // token in the path makes a client. Nothing else is anybody.
  app.addHook('preHandler', async (req) => {
    req.db = db;
    const share = /^\/s\/([A-Za-z0-9_-]+)/.exec(req.url);
    req.who = share
      ? await sharePrincipal(db, share[1])
      : await sessionPrincipal(db, req.cookies[COOKIE]);
  });

  const need = (req: FastifyRequest, action: Action): Principal => {
    if (!req.who) throw Object.assign(new Error('sign in to continue'), { statusCode: 401 });
    require_(req.who.role, action);
    return req.who;
  };

  const html = (reply: FastifyReply, body: string, code = 200) =>
    reply.code(code).type('text/html; charset=utf-8').send(body);

  const setSession = (reply: FastifyReply, token: string) =>
    reply.setCookie(COOKIE, token, {
      path: '/',
      httpOnly: true,
      // Lax is what stops another site from posting these forms on a signed-in
      // visitor's behalf. Every mutation here is a POST, so Lax covers them.
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: SESSION_DAYS * 24 * 60 * 60,
    });

  // ------------------------------------------------------------------ auth

  app.get('/login', async (req, reply) =>
    req.who ? reply.redirect('/') : html(reply, views.authPage({ mode: 'login' })));

  app.post('/login', async (req, reply) => {
    const b = req.body as Record<string, string>;
    try {
      const { token } = await login(db, b.email ?? '', b.password ?? '');
      setSession(reply, token);
      return reply.redirect('/');
    } catch (err) {
      return html(reply, views.authPage({ mode: 'login', error: (err as Error).message }), 401);
    }
  });

  app.get('/signup', async (req, reply) =>
    req.who ? reply.redirect('/') : html(reply, views.authPage({ mode: 'signup' })));

  app.post('/signup', async (req, reply) => {
    const b = req.body as Record<string, string>;
    try {
      await signup(db, { company: b.company ?? '', name: b.name ?? '', email: b.email ?? '', password: b.password ?? '' });
      const { token } = await login(db, b.email ?? '', b.password ?? '');
      setSession(reply, token);
      return reply.redirect('/');
    } catch (err) {
      return html(reply, views.authPage({ mode: 'signup', error: (err as Error).message }), 400);
    }
  });

  app.post('/logout', async (req, reply) => {
    await logout(db, req.cookies[COOKIE]);
    reply.clearCookie(COOKIE, { path: '/' });
    return reply.redirect('/login');
  });

  app.get('/forgot', async (_req, reply) => html(reply, views.authPage({ mode: 'forgot' })));

  app.post('/forgot', async (req, reply) => {
    const b = req.body as Record<string, string>;
    const token = await startPasswordReset(db, b.email ?? '');
    // Always the same answer, so the form cannot be used to discover who has
    // an account. With no mailer wired up the link is logged for the operator.
    if (token) app.log.info({ reset: `/reset/${token}` }, 'password reset issued');
    return html(reply, views.authPage({
      mode: 'forgot',
      notice: token && process.env.NODE_ENV !== 'production'
        ? `Development only, no mailer configured yet: /reset/${token}`
        : 'If that address has an account, a reset link is on its way.',
    }));
  });

  app.get('/reset/:token', async (req, reply) =>
    html(reply, views.authPage({ mode: 'reset', token: (req.params as { token: string }).token })));

  app.post('/reset', async (req, reply) => {
    const b = req.body as Record<string, string>;
    try {
      await finishPasswordReset(db, b.token ?? '', b.password ?? '');
      return html(reply, views.authPage({ mode: 'login', notice: 'Password changed. Sign in with the new one.' }));
    } catch (err) {
      return html(reply, views.authPage({ mode: 'reset', token: b.token, error: (err as Error).message }), 400);
    }
  });

  // ----------------------------------------------------------------- board

  app.get('/', async (req, reply) => {
    if (!req.who) return reply.redirect('/login');
    const who = need(req, 'job:read');
    const [jobs, org] = await Promise.all([store.listJobs(db, who.orgId), store.orgName(db, who.orgId)]);
    return html(reply, views.boardPage({ jobs, who, org, today: today() }));
  });

  app.get('/today', async (req, reply) => {
    const who = need(req, 'item:read');
    const [sheet, org] = await Promise.all([store.daySheet(db, who.orgId), store.orgName(db, who.orgId)]);
    return html(reply, views.todayPage({ sheet, who, org, today: today() }));
  });

  app.get('/closed', async (req, reply) => {
    const who = need(req, 'job:read');
    const [jobs, org] = await Promise.all([store.listJobs(db, who.orgId, { closed: true }), store.orgName(db, who.orgId)]);
    return html(reply, views.closedPage({ jobs, who, org }));
  });

  app.get('/team', async (req, reply) => {
    const who = need(req, 'member:read');
    const [members, links, org] = await Promise.all([
      store.listMembers(db, who.orgId), store.listShareLinks(db, who.orgId), store.orgName(db, who.orgId),
    ]);
    return html(reply, views.teamPage({ members, links, who, org }));
  });

  // ------------------------------------------------------------------ jobs

  app.get('/jobs/:id', async (req, reply) => {
    const who = need(req, 'job:read');
    const id = num((req.params as { id: string }).id);
    const job = await store.getJob(db, who.orgId, id);
    if (!job) return html(reply, views.layout({ title: 'Not found', who, body: '<p class="err">No such job on this board.</p>' }), 404);
    const [items, org] = await Promise.all([store.listItems(db, who.orgId, id), store.orgName(db, who.orgId)]);
    return html(reply, views.jobPage({ job, items, who, org, today: today() }));
  });

  app.post('/jobs', async (req, reply) => {
    const who = need(req, 'job:create');
    const b = req.body as Record<string, string>;
    try {
      const id = await store.createJob(db, who.orgId, {
        num: b.num ?? '', name: b.name ?? '', client: b.client, address: b.address, crew: b.crew, target: b.target,
      });
      return reply.redirect(`/jobs/${id}`);
    } catch (err) {
      const [jobs, org] = await Promise.all([store.listJobs(db, who.orgId), store.orgName(db, who.orgId)]);
      return html(reply, views.boardPage({ jobs, who, org, today: today(), error: (err as Error).message }), 400);
    }
  });

  app.post('/jobs/:id/phase', async (req, reply) => {
    const who = need(req, 'job:phase');
    const id = num((req.params as { id: string }).id);
    await store.setPhase(db, who.orgId, id, (req.body as Record<string, string>).phase ?? '');
    return reply.redirect(`/jobs/${id}`);
  });

  app.post('/jobs/:id/delete', async (req, reply) => {
    const who = need(req, 'job:delete');
    await store.deleteJob(db, who.orgId, num((req.params as { id: string }).id));
    return reply.redirect('/');
  });

  // ----------------------------------------------------------------- items

  app.post('/jobs/:id/items', async (req, reply) => {
    const who = need(req, 'item:create');
    const id = num((req.params as { id: string }).id);
    const b = req.body as Record<string, string>;
    await store.addItem(db, who.orgId, id, { body: b.body ?? '', due: b.due, assignee: b.assignee });
    return reply.redirect(`/jobs/${id}`);
  });

  app.post('/items/:id/toggle', async (req, reply) => {
    const who = need(req, 'item:update');
    await store.toggleItem(db, who.orgId, num((req.params as { id: string }).id));
    return reply.redirect(req.headers.referer ?? '/');
  });

  app.post('/items/:id/delete', async (req, reply) => {
    const who = need(req, 'item:delete');
    await store.deleteItem(db, who.orgId, num((req.params as { id: string }).id));
    return reply.redirect(req.headers.referer ?? '/');
  });

  // ------------------------------------------------------- people and links

  app.post('/members', async (req, reply) => {
    const who = need(req, 'member:invite');
    const b = req.body as Record<string, string>;
    const role = b.role === 'owner' ? 'owner' : 'crew';
    let error: string | undefined;
    let created: string | undefined;
    try {
      await addMember(db, who.orgId, { name: b.name ?? '', email: b.email ?? '', password: b.password ?? '', role });
      created = `${b.email} can sign in now. Have them change the password.`;
    } catch (err) {
      error = (err as Error).message;
    }
    const [members, links, org] = await Promise.all([
      store.listMembers(db, who.orgId), store.listShareLinks(db, who.orgId), store.orgName(db, who.orgId),
    ]);
    return html(reply, views.teamPage({ members, links, who, org, error, created }), error ? 400 : 200);
  });

  app.post('/jobs/:id/share', async (req, reply) => {
    const who = need(req, 'share:create');
    const id = num((req.params as { id: string }).id);
    const b = req.body as Record<string, string>;
    const token = await createShareLink(db, who.orgId, {
      jobId: id, label: b.label ?? '', days: b.days ? Number(b.days) : null,
    });
    const [job, items, org] = await Promise.all([
      store.getJob(db, who.orgId, id), store.listItems(db, who.orgId, id), store.orgName(db, who.orgId),
    ]);
    if (!job) return reply.redirect('/');
    const base = `${req.protocol}://${req.headers.host}`;
    return html(reply, views.jobPage({ job, items, who, org, today: today(), shareUrl: `${base}/s/${token}` }));
  });

  app.post('/shares/:id/revoke', async (req, reply) => {
    const who = need(req, 'share:revoke');
    await revokeShareLink(db, who.orgId, num((req.params as { id: string }).id));
    return reply.redirect('/team');
  });

  // ------------------------------------------------------------ client view

  app.get('/s/:token', async (req, reply) => {
    const who = req.who;
    if (!who || who.role !== 'client') {
      return html(reply, views.layout({ title: 'Link not live', body: '<p class="err">That link has expired or been revoked.</p>' }), 404);
    }
    const all = await store.listJobs(db, who.orgId);
    const jobs = who.jobId ? all.filter((j) => j.id === who.jobId) : all;
    const items = new Map<number, store.Item[]>();
    for (const j of jobs) items.set(j.id, await store.listItems(db, who.orgId, j.id));
    const org = await store.orgName(db, who.orgId);
    return html(reply, views.clientPage({ jobs, items, who, org, today: today() }));
  });

  app.get('/healthz', async () => ({ ok: true, db: db.kind }));

  app.setErrorHandler((err, req, reply) => {
    const code = (err as { statusCode?: number }).statusCode ?? 500;
    if (code === 401) return reply.redirect('/login');
    if (code >= 500) app.log.error(err);
    const shown = code >= 500 ? 'Something went wrong on our side.' : (err as Error).message;
    return html(
      reply,
      views.layout({
        title: code === 403 ? 'Not allowed' : 'Something went wrong',
        who: req.who,
        body: `<p class="err">${views.esc(shown)}</p><p><a href="/">Back to the board</a></p>`,
      }),
      code,
    );
  });

  app.setNotFoundHandler((req, reply) =>
    html(reply, views.layout({ title: 'Not found', who: req.who, body: '<p class="err">No such page.</p><p><a href="/">Back to the board</a></p>' }), 404));

  return app;
}

if (import.meta.filename === process.argv[1]) {
  const db = await connect();
  await migrate(db, { quiet: true });
  const app = await build(db);
  const port = Number(process.env.PORT ?? 4851);
  await app.listen({ port, host: '0.0.0.0' });
  console.log(`punchboard on http://localhost:${port}  (${db.kind})`);
}
