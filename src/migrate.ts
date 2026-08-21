// Migration runner. Files in migrations/ named NNN_name.sql, applied in order,
// each in its own transaction, each recorded with a checksum so an edited file
// that has already run is an error rather than a silent divergence.

import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { connect, type Db } from './db.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = join(HERE, '..', 'migrations');

interface Applied {
  name: string;
  checksum: string;
}

export async function migrate(db: Db, opts: { dir?: string; quiet?: boolean } = {}): Promise<string[]> {
  const dir = opts.dir ?? MIGRATIONS_DIR;
  const say = (m: string) => {
    if (!opts.quiet) console.log(m);
  };

  await db.exec(`
    create table if not exists schema_migrations (
      name        text primary key,
      checksum    text not null,
      applied_at  timestamptz not null default now()
    )
  `);

  const done = new Map(
    (await db.query<Applied>('select name, checksum from schema_migrations')).map((r) => [r.name, r.checksum]),
  );

  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const ran: string[] = [];

  for (const file of files) {
    const sql = await readFile(join(dir, file), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex').slice(0, 16);
    const seen = done.get(file);

    if (seen) {
      if (seen !== checksum) {
        throw new Error(
          `migration ${file} has changed since it was applied (${seen} -> ${checksum}). ` +
            'Add a new migration instead of editing an old one.',
        );
      }
      continue;
    }

    await db.tx(async (t) => {
      await t.exec(sql);
      await t.query('insert into schema_migrations (name, checksum) values ($1, $2)', [file, checksum]);
    });
    ran.push(file);
    say(`applied ${file}`);
  }

  if (!ran.length) say('schema up to date');
  return ran;
}

if (import.meta.filename === process.argv[1]) {
  const db = await connect();
  await migrate(db);
  await db.close();
}
