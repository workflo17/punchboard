// The test this whole design exists for.
//
// Every query here is written the way a tired developer writes one: no org_id
// in the WHERE clause, an id taken straight from a URL, a hostile value shoved
// into the tenant setting. If isolation lived in application code, most of
// these would return another company's punch list. They return nothing,
// because the policy is in the database and the connection has no privilege
// to turn it off.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { freshDb, makeTenant, type Tenant } from './helpers.ts';
import type { Db } from '../src/db.ts';

let db: Db;
let lamont: Tenant;
let koerner: Tenant;

beforeAll(async () => {
  db = await freshDb();
  lamont = await makeTenant(db, 'Lamont', 'lamont');
  koerner = await makeTenant(db, 'Koerner', 'koerner');
});

afterAll(async () => {
  await db.close();
});

describe('reads cannot cross a tenant boundary', () => {
  it('an unqualified select returns only the current org', async () => {
    const jobs = await db.withOrg(lamont.org, (t) => t.query<{ id: number }>('select id from job'));
    expect(jobs.map((j) => j.id)).toEqual([lamont.jobId]);
  });

  it('selecting another org\'s job by its exact id returns nothing', async () => {
    const rows = await db.withOrg(lamont.org, (t) =>
      t.query('select id, name from job where id = $1', [koerner.jobId]),
    );
    expect(rows).toEqual([]);
  });

  it('the same id is visible to the org that owns it', async () => {
    const rows = await db.withOrg(koerner.org, (t) => t.query('select id from job where id = $1', [koerner.jobId]));
    expect(rows).toHaveLength(1);
  });

  it('punch items are fenced even when joined through a foreign job id', async () => {
    const rows = await db.withOrg(lamont.org, (t) =>
      t.query('select i.id from punch_item i join job j on j.id = i.job_id where i.job_id = $1', [koerner.jobId]),
    );
    expect(rows).toEqual([]);
  });

  it('user accounts are fenced, so one company cannot enumerate another\'s staff', async () => {
    const rows = await db.withOrg(lamont.org, (t) => t.query<{ email: string }>('select email from app_user'));
    expect(rows.map((r) => r.email).sort()).toEqual(['crew@lamont.test', 'owner@lamont.test']);
  });

  it('share links are fenced', async () => {
    const rows = await db.withOrg(lamont.org, (t) => t.query('select id from share_link where org_id = $1', [
      koerner.org,
    ]));
    expect(rows).toEqual([]);
  });
});

describe('writes cannot cross a tenant boundary', () => {
  it('updating another org\'s job changes nothing', async () => {
    await db.withOrg(lamont.org, (t) =>
      t.query('update job set name = $1 where id = $2', ['STOLEN', koerner.jobId]),
    );
    const [row] = await db.withOrg(koerner.org, (t) =>
      t.query<{ name: string }>('select name from job where id = $1', [koerner.jobId]),
    );
    expect(row?.name).toBe('Koerner job');
  });

  it('deleting another org\'s punch item leaves it standing', async () => {
    await db.withOrg(lamont.org, (t) => t.query('delete from punch_item where id = $1', [koerner.itemId]));
    const rows = await db.withOrg(koerner.org, (t) =>
      t.query('select id from punch_item where id = $1', [koerner.itemId]),
    );
    expect(rows).toHaveLength(1);
  });

  it('inserting a row stamped with another org is refused by the policy', async () => {
    await expect(
      db.withOrg(lamont.org, (t) =>
        t.query(`insert into job (org_id, num, name) values ($1, 'x', 'planted')`, [koerner.org]),
      ),
    ).rejects.toThrow(/row-level security/i);
  });
});

describe('the tenant setting itself cannot be talked out of', () => {
  it('a missing org setting shows nothing at all rather than everything', async () => {
    const rows = await db.tx(async (t) => {
      await t.exec('set local role punchboard_app');
      return t.query('select id from job');
    });
    expect(rows).toEqual([]);
  });

  it('an injected setting value does not widen the policy', async () => {
    const rows = await db.withOrg("1' or '1'='1", (t) => t.query('select id from job').catch(() => []));
    expect(rows).toEqual([]);
  });

  it('the app role cannot disable the policy on a table it does not own', async () => {
    await expect(
      db.tx(async (t) => {
        await t.exec('set local role punchboard_app');
        await t.exec('alter table job disable row level security');
      }),
    ).rejects.toThrow(/must be owner|permission denied/i);
  });

  it('the app role cannot write its own policy', async () => {
    await expect(
      db.tx(async (t) => {
        await t.exec('set local role punchboard_app');
        await t.exec('create policy sneaky on job using (true)');
      }),
    ).rejects.toThrow(/must be owner|permission denied/i);
  });

  it('the setting does not survive the transaction that set it', async () => {
    await db.withOrg(lamont.org, (t) => t.query('select 1'));
    const [row] = await db.query<{ v: string | null }>(
      `select current_setting('app.org_id', true) as v`,
    );
    expect(row?.v ?? '').toBe('');
  });
});
