import { connect, type Db } from '../src/db.ts';
import { migrate } from '../src/migrate.ts';
import { signup, addMember, type UserRow } from '../src/auth.ts';

/** A fresh in-process Postgres with the schema applied. No container, no port. */
export async function freshDb(): Promise<Db> {
  const db = await connect({ url: undefined });
  await migrate(db, { quiet: true });
  return db;
}

export interface Tenant {
  org: number;
  owner: UserRow;
  crew: UserRow;
  jobId: number;
  itemId: number;
}

/** One org with an owner, a crew member, a job and a punch item on it. */
export async function makeTenant(db: Db, company: string, slug: string): Promise<Tenant> {
  const owner = await signup(db, {
    company,
    name: `${company} owner`,
    email: `owner@${slug}.test`,
    password: 'a-long-enough-password',
  });
  const crew = await addMember(db, owner.org_id, {
    name: `${company} crew`,
    email: `crew@${slug}.test`,
    password: 'a-long-enough-password',
    role: 'crew',
  });

  const { jobId, itemId } = await db.withOrg(owner.org_id, async (t) => {
    const [job] = await t.query<{ id: number }>(
      `insert into job (org_id, num, name, client, phase)
       values ($1, $2, $3, $4, 'active') returning id`,
      [owner.org_id, `${slug}-001`, `${company} job`, `${company} client`],
    );
    if (!job) throw new Error('job insert returned nothing');
    const [item] = await t.query<{ id: number }>(
      `insert into punch_item (org_id, job_id, body) values ($1, $2, $3) returning id`,
      [owner.org_id, job.id, `${company} punch item`],
    );
    if (!item) throw new Error('item insert returned nothing');
    return { jobId: job.id, itemId: item.id };
  });

  return { org: owner.org_id, owner, crew, jobId, itemId };
}
