import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { baseline, loadMigrations, pending, type Migration } from '../scripts/migrate.js';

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
