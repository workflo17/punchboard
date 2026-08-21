// Demo data: one contractor, two accounts, six live jobs and a closed one.
// Safe to run twice; it does nothing if the demo owner already exists.

import { connect } from './db.ts';
import { migrate } from './migrate.ts';
import { signup, addMember } from './auth.ts';
import { createJob, addItem, setPhase } from './store.ts';

const OWNER = 'don@lamont.test';
const PASSWORD = 'punchboard-demo';

const JOBS: {
  num: string; name: string; client: string; address: string; crew: string;
  phase?: string; target?: string; items: [string, string, number | null][];
}[] = [
  {
    num: '24-118', name: 'Kitchen gut and rebuild', client: 'Alvarez', address: '14 Ridge Rd, Beacon',
    crew: 'Ray, Miguel', target: plus(9),
    items: [
      ['Return the wrong cabinet pulls', 'Ray', 1],
      ['Caulk the backsplash where it meets the range', 'Miguel', 3],
      ['Touch up paint behind the fridge', 'Miguel', 5],
      ['Cabinet door 3 sits proud, adjust the hinge', 'Ray', -2],
    ],
  },
  {
    num: '24-120', name: 'Hall bath tile', client: 'Weber', address: '8 Cliff St, Cold Spring',
    crew: 'Ray', phase: 'punchout', target: plus(2),
    items: [
      ['Grout haze on the shower floor', 'Ray', 0],
      ['Trim ring for the shower valve', 'Ray', -1],
      ['Silicone the tub to tile joint', '', 2],
    ],
  },
  {
    num: '24-131', name: 'Deck rebuild', client: 'Okafor', address: '221 Mill Hollow, Garrison',
    crew: 'Miguel, Tom', target: plus(21),
    items: [
      ['Flash the ledger before the inspector comes back', 'Tom', 4],
      ['Stair stringer spacing is out at the bottom riser', 'Miguel', 6],
    ],
  },
  {
    num: '24-134', name: 'Garage slab and apron', client: 'Weber', address: '8 Cliff St, Cold Spring',
    crew: 'Tom', phase: 'scheduled', target: plus(30),
    items: [['Confirm the pour date with the concrete supplier', 'Tom', 8]],
  },
  {
    num: '24-140', name: 'Front porch columns', client: 'Delgado', address: '3 Wolcott Ave, Beacon',
    crew: '', phase: 'bidding',
    items: [['Price the fiberglass columns against cedar', '', null]],
  },
  {
    num: '24-141', name: 'Basement egress window', client: 'Alvarez', address: '14 Ridge Rd, Beacon',
    crew: 'Ray', phase: 'hold',
    items: [['Waiting on the variance hearing', 'Ray', null]],
  },
  {
    num: '24-102', name: 'Roof and gutters', client: 'Nakamura', address: '77 Sunset Dr, Fishkill',
    crew: 'Tom', phase: 'done',
    items: [['Final walk with the homeowner', 'Tom', -30]],
  },
];

function plus(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

const db = await connect();
await migrate(db, { quiet: true });

const [existing] = await db.query('select 1 from app_user where lower(email) = $1', [OWNER]);
if (existing) {
  console.log('demo data already present, nothing to do');
} else {
  const owner = await signup(db, { company: 'Lamont Construction', name: 'Don Florencio', email: OWNER, password: PASSWORD });
  await addMember(db, owner.org_id, { name: 'Ray Santos', email: 'ray@lamont.test', password: PASSWORD, role: 'crew' });

  for (const j of JOBS) {
    const id = await createJob(db, owner.org_id, {
      num: j.num, name: j.name, client: j.client, address: j.address, crew: j.crew, target: j.target ?? null,
    });
    for (const [body, assignee, dueIn] of j.items) {
      await addItem(db, owner.org_id, id, { body, assignee, due: dueIn === null ? null : plus(dueIn) });
    }
    if (j.phase) await setPhase(db, owner.org_id, id, j.phase);
  }

  console.log(`seeded ${JOBS.length} jobs`);
  console.log(`  owner  ${OWNER} / ${PASSWORD}`);
  console.log(`  crew   ray@lamont.test / ${PASSWORD}`);
}

await db.close();
