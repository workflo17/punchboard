// One query interface over two very different Postgres deployments.
//
// With DATABASE_URL set we talk to a real server through pg. Without it we run
// PGlite, which is Postgres 18 compiled to WebAssembly and living in this
// process. That is not a mock or an in-memory imitation: policies, roles,
// FORCE ROW LEVEL SECURITY and set_config all behave exactly as they do on the
// server, which is the only reason the RLS tests are worth anything.
//
// The payoff is that `npm test` needs no database, no container and no
// account, and production is one environment variable away.

import { PGlite } from '@electric-sql/pglite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface Tx {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
}

export interface Db extends Tx {
  tx<T>(fn: (t: Tx) => Promise<T>): Promise<T>;
  /**
   * Run inside a transaction as the unprivileged application role with
   * app.org_id pinned. Everything a signed-in user does goes through here, so
   * a forgotten WHERE clause returns nothing rather than another org's work.
   */
  withOrg<T>(orgId: number | string, fn: (t: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  kind: 'pglite' | 'pg';
}

function pglite(dir: string | undefined): Db {
  // PGlite will create its own data directory but not the parents above it, so
  // a fresh clone with PGLITE_DIR=.data/pg fails on mkdir before it ever boots.
  if (dir) mkdirSync(dirname(resolve(dir)), { recursive: true });
  const pg = new PGlite(dir);

  const wrap = (target: { query: PGlite['query']; exec: PGlite['exec'] }): Tx => ({
    async query<T>(sql: string, params: unknown[] = []) {
      const res = await target.query(sql, params);
      return res.rows as T[];
    },
    async exec(sql: string) {
      await target.exec(sql);
    },
  });

  const base = wrap(pg);

  const db: Db = {
    kind: 'pglite',
    query: base.query,
    exec: base.exec,
    async tx<T>(fn: (t: Tx) => Promise<T>) {
      return (await pg.transaction(async (t) => fn(wrap(t as never)))) as T;
    },
    async withOrg<T>(orgId: number | string, fn: (t: Tx) => Promise<T>) {
      return db.tx(async (t) => {
        await enterTenant(t, orgId);
        return fn(t);
      });
    },
    async close() {
      await pg.close();
    },
  };
  return db;
}

async function server(url: string): Promise<Db> {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url, max: 10 });

  const wrap = (c: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }): Tx => ({
    async query<T>(sql: string, params: unknown[] = []) {
      const res = await c.query(sql, params);
      return res.rows as T[];
    },
    async exec(sql: string) {
      await c.query(sql);
    },
  });

  const db: Db = {
    kind: 'pg',
    async query<T>(sql: string, params: unknown[] = []) {
      const res = await pool.query(sql, params);
      return res.rows as T[];
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
    async tx<T>(fn: (t: Tx) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const out = await fn(wrap(client));
        await client.query('commit');
        return out;
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
    },
    async withOrg<T>(orgId: number | string, fn: (t: Tx) => Promise<T>) {
      return db.tx(async (t) => {
        await enterTenant(t, orgId);
        return fn(t);
      });
    },
    async close() {
      await pool.end();
    },
  };
  return db;
}

/**
 * Drop to the application role first, then pin the org. That order fails
 * closed: if the second statement throws, the transaction is already running
 * with no privileges and current_org() is null, so every policy matches
 * nothing. The reverse order would leave a window as the owning role.
 */
async function enterTenant(t: Tx, orgId: number | string): Promise<void> {
  await t.exec('set local role punchboard_app');
  await t.query('select set_config($1, $2, true)', ['app.org_id', String(orgId)]);
}

export async function connect(opts: { url?: string; dir?: string } = {}): Promise<Db> {
  const url = opts.url ?? process.env.DATABASE_URL;
  if (url) return server(url);
  return pglite(opts.dir ?? process.env.PGLITE_DIR);
}
