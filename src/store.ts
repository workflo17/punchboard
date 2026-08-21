// Every read and write a signed-in person makes goes through here, and every
// function in the file opens with db.withOrg. That is the rule: no query in
// this application reaches a table except inside a transaction that has already
// dropped to punchboard_app and pinned app.org_id.
//
// Notice what is missing from the SQL below: `and org_id = $n`. It is not an
// oversight. The policy adds it, on every table, for every statement, and
// test/rls.test.ts is what keeps that claim honest.

import type { Db } from './db.ts';
import { BadRequest } from './auth.ts';

export const PHASES = ['bidding', 'scheduled', 'active', 'punchout', 'hold', 'done'] as const;
export type Phase = (typeof PHASES)[number];

export const PHASE_LABEL: Record<Phase, string> = {
  bidding: 'Bidding',
  scheduled: 'Scheduled',
  active: 'Active',
  punchout: 'Punch-out',
  hold: 'On hold',
  done: 'Closed',
};

const BOARD_ORDER: Phase[] = ['active', 'punchout', 'scheduled', 'bidding', 'hold'];

export interface Job {
  id: number;
  num: string;
  name: string;
  client: string;
  address: string;
  crew: string;
  notes: string;
  phase: Phase;
  target: string | null;
  open_count: number;
  done_count: number;
  blocked_count: number;
}

export interface Item {
  id: number;
  job_id: number;
  body: string;
  done: boolean;
  due: string | null;
  assignee: string;
  blocked_on: string;
  position: number;
}

const JOB_COLUMNS = `
  j.id, j.num, j.name, j.client, j.address, j.crew, j.notes, j.phase, j.target,
  coalesce(c.open_count, 0)::int    as open_count,
  coalesce(c.done_count, 0)::int    as done_count,
  coalesce(c.blocked_count, 0)::int as blocked_count`;

const JOB_COUNTS = `
  left join (
    select job_id,
           count(*) filter (where not done)                              as open_count,
           count(*) filter (where done)                                  as done_count,
           count(*) filter (where not done and blocked_on <> '')         as blocked_count
      from punch_item group by job_id
  ) c on c.job_id = j.id`;

export async function listJobs(db: Db, orgId: number, opts: { closed?: boolean } = {}): Promise<Job[]> {
  const jobs = await db.withOrg(orgId, (t) =>
    t.query<Job>(
      `select ${JOB_COLUMNS} from job j ${JOB_COUNTS}
        where j.phase ${opts.closed ? '=' : '<>'} 'done'
        order by j.target nulls last, j.num`,
    ),
  );
  if (opts.closed) return jobs;
  return jobs.sort((a, b) => BOARD_ORDER.indexOf(a.phase) - BOARD_ORDER.indexOf(b.phase));
}

export async function getJob(db: Db, orgId: number, id: number): Promise<Job | null> {
  const [job] = await db.withOrg(orgId, (t) =>
    t.query<Job>(`select ${JOB_COLUMNS} from job j ${JOB_COUNTS} where j.id = $1`, [id]),
  );
  return job ?? null;
}

export async function listItems(db: Db, orgId: number, jobId: number): Promise<Item[]> {
  return db.withOrg(orgId, (t) =>
    t.query<Item>(
      `select id, job_id, body, done, due, assignee, blocked_on, position
         from punch_item where job_id = $1 order by done, position, id`,
      [jobId],
    ),
  );
}

/** The day sheet: what is late, what is due, what is waiting on somebody else. */
export async function daySheet(db: Db, orgId: number): Promise<{
  overdue: (Item & { job: string })[];
  today: (Item & { job: string })[];
  week: (Item & { job: string })[];
  blocked: (Item & { job: string })[];
}> {
  const rows = await db.withOrg(orgId, (t) =>
    t.query<Item & { job: string; bucket: string }>(
      `select i.id, i.job_id, i.body, i.done, i.due, i.assignee, i.blocked_on, i.position,
              j.num || ' ' || j.name as job,
              case
                when i.blocked_on <> ''                   then 'blocked'
                when i.due is null                        then 'later'
                when i.due <  current_date                then 'overdue'
                when i.due =  current_date                then 'today'
                when i.due <= current_date + 7            then 'week'
                else 'later'
              end as bucket
         from punch_item i
         join job j on j.id = i.job_id
        where not i.done and j.phase <> 'done'
        order by i.due nulls last, j.num`,
    ),
  );
  const pick = (b: string) => rows.filter((r) => r.bucket === b);
  return { overdue: pick('overdue'), today: pick('today'), week: pick('week'), blocked: pick('blocked') };
}

export async function createJob(
  db: Db,
  orgId: number,
  input: { num: string; name: string; client?: string; address?: string; crew?: string; target?: string | null },
): Promise<number> {
  if (!input.name?.trim()) throw new BadRequest('the job needs a name');
  const [row] = await db.withOrg(orgId, (t) =>
    t.query<{ id: number }>(
      `insert into job (org_id, num, name, client, address, crew, target)
       values ($1, $2, $3, $4, $5, $6, nullif($7, '')::date) returning id`,
      [
        orgId,
        input.num?.trim() || nextNumber(),
        input.name.trim(),
        input.client?.trim() ?? '',
        input.address?.trim() ?? '',
        input.crew?.trim() ?? '',
        input.target ?? '',
      ],
    ),
  );
  if (!row) throw new Error('job insert returned nothing');
  return row.id;
}

export async function setPhase(db: Db, orgId: number, jobId: number, phase: string): Promise<void> {
  if (!(PHASES as readonly string[]).includes(phase)) throw new BadRequest(`${phase} is not a phase`);
  await db.withOrg(orgId, (t) => t.query('update job set phase = $1 where id = $2', [phase, jobId]));
}

export async function deleteJob(db: Db, orgId: number, jobId: number): Promise<void> {
  await db.withOrg(orgId, (t) => t.query('delete from job where id = $1', [jobId]));
}

export async function addItem(
  db: Db,
  orgId: number,
  jobId: number,
  input: { body: string; due?: string | null; assignee?: string },
): Promise<number> {
  if (!input.body?.trim()) throw new BadRequest('the item needs a description');

  return db.withOrg(orgId, async (t) => {
    // The job lookup is the authorization check. A job id from another org
    // returns no row, so the item can never be attached to it.
    const [job] = await t.query<{ id: number }>('select id from job where id = $1', [jobId]);
    if (!job) throw new BadRequest('that job is not on your board');

    const [pos] = await t.query<{ next: number }>(
      'select coalesce(max(position), 0) + 1 as next from punch_item where job_id = $1',
      [jobId],
    );
    const [row] = await t.query<{ id: number }>(
      `insert into punch_item (org_id, job_id, body, due, assignee, position)
       values ($1, $2, $3, nullif($4, '')::date, $5, $6) returning id`,
      [orgId, jobId, input.body.trim(), input.due ?? '', input.assignee?.trim() ?? '', pos?.next ?? 1],
    );
    if (!row) throw new Error('item insert returned nothing');
    return row.id;
  });
}

export async function toggleItem(db: Db, orgId: number, itemId: number): Promise<void> {
  await db.withOrg(orgId, (t) =>
    t.query(
      `update punch_item
          set done = not done,
              done_at = case when done then null else now() end
        where id = $1`,
      [itemId],
    ),
  );
}

export async function updateItem(
  db: Db,
  orgId: number,
  itemId: number,
  patch: { due?: string | null; assignee?: string; blocked_on?: string },
): Promise<void> {
  await db.withOrg(orgId, (t) =>
    t.query(
      `update punch_item
          set due        = coalesce(nullif($2, '')::date, due),
              assignee   = coalesce($3, assignee),
              blocked_on = coalesce($4, blocked_on)
        where id = $1`,
      [itemId, patch.due ?? '', patch.assignee ?? null, patch.blocked_on ?? null],
    ),
  );
}

export async function deleteItem(db: Db, orgId: number, itemId: number): Promise<void> {
  await db.withOrg(orgId, (t) => t.query('delete from punch_item where id = $1', [itemId]));
}

export async function listMembers(db: Db, orgId: number) {
  return db.withOrg(orgId, (t) =>
    t.query<{ id: number; name: string; email: string; role: string; disabled_at: string | null }>(
      'select id, name, email, role, disabled_at from app_user order by role, name',
    ),
  );
}

export async function listShareLinks(db: Db, orgId: number) {
  return db.withOrg(orgId, (t) =>
    t.query<{ id: number; job_id: number | null; label: string; expires_at: string | null; revoked_at: string | null }>(
      `select id, job_id, label, expires_at, revoked_at from share_link
        where revoked_at is null order by created_at desc`,
    ),
  );
}

export async function orgName(db: Db, orgId: number): Promise<string> {
  const [row] = await db.withOrg(orgId, (t) => t.query<{ name: string }>('select name from org'));
  return row?.name ?? 'Punchboard';
}

function nextNumber(): string {
  const now = new Date();
  return `${String(now.getFullYear()).slice(2)}-${String(now.getMonth() * 30 + now.getDate()).padStart(3, '0')}`;
}
