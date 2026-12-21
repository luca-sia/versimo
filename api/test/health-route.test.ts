import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type postgres from 'postgres';

import { createWorker, type Env } from '../src/worker.js';

const env: Env = {
  HYPERDRIVE: { connectionString: 'postgres://nobody@127.0.0.1:1/none' },
  ISSUER: 'https://idp.example',
  CLIENT_ID: 'versimo',
  APP_ORIGIN: 'https://versimo.test',
  CLIENT_SECRET: 'client-secret',
  SESSION_SECRET: 'a-session-secret-that-is-long-enough-1234',
};

function db(
  result: () => Promise<ReadonlyArray<{ ok?: unknown }>>,
  seen?: string[],
): postgres.Sql {
  const sql = (async (strings: TemplateStringsArray) => {
    seen?.push(strings.join('?').replace(/\s+/g, ' ').trim());
    return result();
  }) as unknown as postgres.Sql;
  sql.end = async () => {};
  return sql;
}

describe('GET /api/health', () => {
  it('returns 200 when Postgres answers and the real read path passes', async () => {
    const queries: string[] = [];
    const worker = createWorker(() => db(async () => [{ ok: 1 }], queries));
    const res = await worker.fetch(new Request('https://versimo.test/api/health'), env, { waitUntil() {} });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok', db: 'ok', read: 'ok' });
    assert.match(res.headers.get('x-trace-id') ?? '', /^[A-Za-z0-9_-]{8,64}$/);
    assert.ok(queries.some((q) => q === 'select 1 as ok'));
    assert.ok(queries.some((q) => /^select .* from projects\b/.test(q)), 'health reads projects');
    assert.ok(queries.some((q) => /^select .* from modules\b/.test(q)), 'health reads modules');
  });

  it('returns 503 when Postgres answers but the real read path fails', async () => {
    const worker = createWorker(() => {
      const sql = (async (strings: TemplateStringsArray) => {
        const query = strings.join('?');
        if (query.includes('select 1')) return [{ ok: 1 }];
        throw new Error('relation "projects" does not exist');
      }) as unknown as postgres.Sql;
      sql.end = async () => {};
      return sql;
    });
    const res = await worker.fetch(new Request('https://versimo.test/api/health'), env, { waitUntil() {} });
    assert.equal(res.status, 503);
    const text = await res.text();
    assert.equal(text, '{"status":"error","db":"ok","read":"error"}');
    assert.equal(text.includes('projects'), false);
  });

  it('returns 503 when Postgres does not answer, with no error text', async () => {
    const worker = createWorker(() =>
      db(async () => {
        throw new Error('password=hunter2 user@example.com');
      }),
    );
    const res = await worker.fetch(
      new Request('https://versimo.test/api/health', { headers: { 'x-trace-id': 'trace-12345678' } }),
      env,
      { waitUntil() {} },
    );
    assert.equal(res.status, 503);
    const text = await res.text();
    assert.equal(text, '{"status":"error","db":"error","read":"error"}');
    assert.equal(text.includes('hunter2'), false);
    assert.equal(res.headers.get('x-trace-id'), 'trace-12345678');
  });

  it('names the Worker version when Cloudflare gives it, on success and on failure', async () => {
    const withVersion: Env = { ...env, CF_VERSION_METADATA: { id: '0d4e7f03-aaaa-bbbb-cccc-000000000000' } };
    const up = createWorker(() => db(async () => [{ ok: 1 }]));
    const ok = await up.fetch(new Request('https://versimo.test/api/health'), withVersion, { waitUntil() {} });
    assert.deepEqual(await ok.json(), { status: 'ok', db: 'ok', read: 'ok', version: '0d4e7f03-aaaa-bbbb-cccc-000000000000' });
    const down = createWorker(() =>
      db(async () => {
        throw new Error('down');
      }),
    );
    const bad = await down.fetch(new Request('https://versimo.test/api/health'), withVersion, { waitUntil() {} });
    assert.equal(bad.status, 503);
    assert.deepEqual(await bad.json(), { status: 'error', db: 'error', read: 'error', version: '0d4e7f03-aaaa-bbbb-cccc-000000000000' });
  });
});
