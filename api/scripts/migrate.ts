/**
 * Applies api/migrations in name order, each once, and records it in the
 * versimo_migrations table with its checksum. A recorded file whose text has
 * changed stops the run before anything is applied.
 *
 *   DATABASE_URL=postgres://... npm run migrate -- [--dry-run]
 *   DATABASE_URL=postgres://... npm run migrate -- --baseline 0006_history_actor.sql
 *
 * --baseline records every file up to and including the one named as applied
 * without running it, for a database migrated by hand. It needs an empty record.
 *
 * MIGRATE_SET_ROLE names a role to act as (the owner of the tables), so the
 * login role only needs to be a member of it.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import postgres from 'postgres';

export interface Migration {
  name: string;
  sql: string;
  sha256: string;
}

export interface Applied {
  name: string;
  sha256: string;
}

const MIGRATION_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;
const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const LOCK_KEY = 760_402_684;

export function loadMigrations(dir: string): Migration[] {
  return readdirSync(dir)
    .filter((name) => MIGRATION_NAME.test(name))
    .sort()
    .map((name) => {
      const sql = readFileSync(join(dir, name), 'utf8');
      return { name, sql, sha256: createHash('sha256').update(sql).digest('hex') };
    });
}

/** The migrations still to apply, or an error when the record and the files disagree. */
export function pending(files: Migration[], applied: Applied[]): Migration[] {
  const byName = new Map(files.map((m) => [m.name, m]));
  for (const a of applied) {
    const file = byName.get(a.name);
    if (!file) throw new Error(`${a.name} is recorded as applied but is not in migrations/.`);
    if (file.sha256 !== a.sha256) throw new Error(`${a.name} has changed since it was applied. Add a new migration instead.`);
  }
  const done = new Set(applied.map((a) => a.name));
  return files.filter((m) => !done.has(m.name));
}

/** The files to record as applied without running, for --baseline. */
export function baseline(files: Migration[], applied: Applied[], through: string): Migration[] {
  if (applied.length > 0) throw new Error('--baseline needs an empty record.');
  const at = files.findIndex((m) => m.name === through);
  if (at < 0) throw new Error(`${through} is not in migrations/.`);
  return files.slice(0, at + 1);
}

/** What the acting role may do, for the log. It only reads, names no role but its own and never stops the run. */
export async function report(sql: postgres.Sql): Promise<void> {
  try {
    const [row] = await sql<{ role: string; owner: boolean; create: boolean; same: number; others: number }[]>`
      select current_user as role,
        (select pg_get_userbyid(datdba) = current_user from pg_database where datname = current_database()) as owner,
        has_database_privilege(current_database(), 'CREATE') as create,
        count(*) filter (where usename = current_user)::int as same,
        count(*) filter (where usename <> current_user)::int as others
      from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()`;
    const yes = (on: boolean) => (on ? 'yes' : 'no');
    console.log(`database: acting as ${row!.role}, owns the database: ${yes(row!.owner)}, can create a schema: ${yes(row!.create)}`);
    // The live API keeps connections open, so its role shows here.
    console.log(`database: other sessions open now: ${row!.same} logged in as ${row!.role}, ${row!.others} as another role`);
  } catch {
    console.log('database: could not read what the role may do');
  }
}

async function main(argv: string[]) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('Set DATABASE_URL.');
  const role = process.env.MIGRATE_SET_ROLE ?? '';
  if (role && !ROLE_NAME.test(role)) throw new Error('MIGRATE_SET_ROLE is not a plain role name.');
  const dryRun = argv.includes('--dry-run');
  const b = argv.indexOf('--baseline');
  const through = b >= 0 ? argv[b + 1] : undefined;
  if (b >= 0 && !through) throw new Error('--baseline needs a migration file name.');
  const files = loadMigrations(fileURLToPath(new URL('../migrations/', import.meta.url)));
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {}, connect_timeout: 15 });
  try {
    if (role) await sql.unsafe(`set role ${role}`);
    await report(sql);
    await sql`select pg_advisory_lock(${LOCK_KEY})`;
    const [row] = await sql<{ exists: boolean }[]>`select to_regclass('versimo_migrations') is not null as exists`;
    const exists = row?.exists === true;
    if (!exists && !dryRun) {
      await sql`create table versimo_migrations (
        name text primary key,
        sha256 text not null,
        applied_at timestamptz not null default now()
      )`;
    }
    const applied = exists ? await sql<Applied[]>`select name, sha256 from versimo_migrations order by name` : [];
    if (through) {
      const marked = baseline(files, applied, through);
      for (const m of marked) {
        if (!dryRun) await sql`insert into versimo_migrations (name, sha256) values (${m.name}, ${m.sha256})`;
        console.log(`migrations: ${dryRun ? 'would record' : 'recorded'} ${m.name} without running it`);
      }
      return;
    }
    const todo = pending(files, applied);
    if (todo.length === 0) {
      console.log(`migrations: none to apply, ${applied.length} recorded`);
      return;
    }
    for (const m of todo) {
      if (dryRun) {
        console.log(`migrations: would apply ${m.name}`);
        continue;
      }
      await sql.unsafe(m.sql);
      await sql`insert into versimo_migrations (name, sha256) values (${m.name}, ${m.sha256})`;
      console.log(`migrations: applied ${m.name}`);
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
