import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { describe, it, mock } from 'node:test';

import { baseline, loadMigrations, pending, report, type Migration } from '../scripts/migrate.js';

const m = (name: string, sha256 = `sha-${name}`): Migration => ({ name, sql: '', sha256 });

describe('migrate', () => {
  it('reads every migration in name order with a checksum', () => {
    const files = loadMigrations(fileURLToPath(new URL('../migrations/', import.meta.url)));
    assert.ok(files.length >= 6);
    assert.deepEqual(files.map((f) => f.name), [...files.map((f) => f.name)].sort());
    assert.ok(files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256) && f.sql.length > 0));
  });

  it('applies everything on an empty record', () => {
    assert.deepEqual(pending([m('0001_a.sql'), m('0002_b.sql')], []).map((f) => f.name), ['0001_a.sql', '0002_b.sql']);
  });

  it('skips what is recorded and keeps the order', () => {
    const files = [m('0001_a.sql'), m('0002_b.sql'), m('0003_c.sql')];
    assert.deepEqual(pending(files, [{ name: '0001_a.sql', sha256: 'sha-0001_a.sql' }]).map((f) => f.name), ['0002_b.sql', '0003_c.sql']);
  });

  it('stops when an applied migration has changed', () => {
    assert.throws(() => pending([m('0001_a.sql', 'new')], [{ name: '0001_a.sql', sha256: 'old' }]), /has changed/);
  });

  it('stops when an applied migration is missing', () => {
    assert.throws(() => pending([m('0002_b.sql')], [{ name: '0001_a.sql', sha256: 'x' }]), /not in migrations/);
  });

  it('baselines every file up to the one named, only on an empty record', () => {
    const files = [m('0001_a.sql'), m('0002_b.sql'), m('0003_c.sql')];
    assert.deepEqual(baseline(files, [], '0002_b.sql').map((f) => f.name), ['0001_a.sql', '0002_b.sql']);
    assert.throws(() => baseline(files, [], '0009_z.sql'), /not in migrations/);
    assert.throws(() => baseline(files, [{ name: '0001_a.sql', sha256: 'sha-0001_a.sql' }], '0002_b.sql'), /empty record/);
  });
});

type ReportSql = Parameters<typeof report>[0];

async function captureReport(rows: unknown[] | Error) {
  const logs: string[] = [];
  const queries: string[] = [];
  const log = mock.method(console, 'log', (...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  const sql = ((strings: TemplateStringsArray) => {
    queries.push(strings.join(''));
    return rows instanceof Error ? Promise.reject(rows) : Promise.resolve(rows);
  }) as unknown as ReportSql;
  try {
    await report(sql);
  } finally {
    log.mock.restore();
  }
  return { logs, queries };
}

describe('report', () => {
  it('prints the role summary on two lines', async () => {
    const { logs } = await captureReport([{ role: 'app_owner', owner: true, create: false, same: 2, others: 3 }]);
    assert.deepEqual(logs, [
      'database: acting as app_owner, owns the database: yes, can create a schema: no',
      'database: other sessions open now: 2 logged in as app_owner, 3 as another role',
    ]);
  });

  it('compares the database owner by name so any role name works', async () => {
    const { queries } = await captureReport([{ role: 'app_owner', owner: false, create: true, same: 0, others: 0 }]);
    assert.equal(queries.length, 1);
    assert.match(queries[0]!, /pg_get_userbyid\(datdba\) = current_user/);
    assert.doesNotMatch(queries[0]!, /regrole/);
  });

  it('says so when the role cannot be read and lets the run go on', async () => {
    const { logs } = await captureReport(new Error('permission denied'));
    assert.deepEqual(logs, ['database: could not read what the role may do']);
  });
});
