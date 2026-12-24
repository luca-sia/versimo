/**
 * BACKUP.md must keep up with what the Worker holds: a new bucket, database binding
 * or secret fails here until the backup definition names it.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const doc = () => {
  assert.ok(existsSync(new URL('../BACKUP.md', import.meta.url)), 'api/BACKUP.md is missing');
  return read('BACKUP.md');
};

/** The text under one `## ` heading. */
function section(title: string): string {
  const found = doc()
    .split(/^## /m)
    .find((part) => part.startsWith(`${title}\n`));
  assert.ok(found, `BACKUP.md has no "${title}" section`);
  return found;
}

/** Comment lines go, so a commented out binding is not counted. No string in this file starts a line with //. */
const config = () => JSON.parse(read('wrangler.jsonc').replace(/^\s*\/\/.*$/gm, '')) as { hyperdrive?: { id: string }[]; r2_buckets?: { bucket_name: string }[] };

/** Every member of `Env` in the Worker whose name says it is secret. */
function secretNames(): string[] {
  const env = /export interface Env \{\n([\s\S]*?)\n\}/.exec(read('src/worker.ts'))?.[1] ?? '';
  return [...env.matchAll(/^ {2}([A-Z0-9_]*(?:SECRET|TOKEN|_KEY|CLIENT_ID)[A-Z0-9_]*)\??:/gm)].map((m) => m[1]!).filter((name) => name !== 'CLIENT_ID' && name !== 'GITHUB_CLIENT_ID' && name !== 'OKMS_KEY_ID');
}

describe('the backup definition of the API', () => {
  it('names every database binding and bucket in wrangler.jsonc', () => {
    const { hyperdrive = [], r2_buckets = [] } = config();
    const held = section('What is held');
    assert.ok(hyperdrive.length > 0 && r2_buckets.length > 0, 'wrangler.jsonc was not read');
    for (const { id } of hyperdrive) assert.ok(held.includes(id), `Hyperdrive ${id} is not in BACKUP.md`);
    for (const { bucket_name } of r2_buckets) assert.ok(held.includes(`\`${bucket_name}\``), `bucket ${bucket_name} is not in BACKUP.md`);
  });

  it('names every secret the Worker reads', () => {
    const names = secretNames();
    assert.ok(names.includes('SESSION_SECRET') && names.includes('UPDATES_SIGNING_KEY'), 'Env was not read');
    const secrets = section('Secrets');
    for (const name of names) assert.ok(secrets.includes(`\`${name}\``), `secret ${name} is not in BACKUP.md`);
  });

  it('has a written restore step for the database and for the bucket', () => {
    const database = section('Restore the database');
    for (const step of ['pgbackrest-extract@versimo.service', 'pg_restore', 'erased_projects', '/api/health']) assert.ok(database.includes(step), `database restore does not mention ${step}`);
    assert.match(section('Restore the update bundles'), /rclone copy .*versimo-updates/);
  });

  it('is linked from the README', () => {
    assert.match(read('README.md'), /\]\(BACKUP\.md\)/);
  });
});
