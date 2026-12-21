import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { healthBody, pingDb, readAppPath } from '../src/health.js';

describe('health checks', () => {
  it('reads the real projects and modules tables, not only select 1', async () => {
    const queries: string[] = [];
    const sql = (async (strings: TemplateStringsArray) => {
      queries.push(strings.join('?').replace(/\s+/g, ' ').trim());
      return [];
    }) as unknown as Parameters<typeof readAppPath>[0];
    assert.equal(await readAppPath(sql), true);
    assert.equal(queries.length, 2);
    assert.match(queries[0]!, /^select .* from projects\b/);
    assert.match(queries[1]!, /^select .* from modules\b/);
    assert.ok(queries.some((q) => q.includes('created_at') && q.includes('updated_at')));
    assert.ok(queries.some((q) => q.includes('rollout') && q.includes('healthy')));
  });

  it('an empty database is healthy: the read path proved the tables answer', async () => {
    const sql = (async () => []) as unknown as Parameters<typeof readAppPath>[0];
    assert.equal(await readAppPath(sql), true);
  });

  it('a missing table or failed read is unhealthy, not a crash', async () => {
    const sql = (async () => {
      throw new Error('relation "projects" does not exist');
    }) as unknown as Parameters<typeof readAppPath>[0];
    assert.equal(await readAppPath(sql), false);
  });

  it('reports db, read path and version together', async () => {
    assert.deepEqual(healthBody(true, true), { status: 'ok', db: 'ok', read: 'ok' });
    assert.deepEqual(healthBody(true, true, 'cf-v1'), { status: 'ok', db: 'ok', read: 'ok', version: 'cf-v1' });
    assert.deepEqual(healthBody(true, false), { status: 'error', db: 'ok', read: 'error' });
    assert.deepEqual(healthBody(false, false, 'cf-v1'), { status: 'error', db: 'error', read: 'error', version: 'cf-v1' });
    assert.equal(await pingDb(async () => [{ ok: 1 }]), true);
  });
});
