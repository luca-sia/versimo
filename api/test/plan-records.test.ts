import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';

import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';
import { recordCacheUrl } from '../src/records-edge.js';
import { DEPLOY_KEY, ORIGIN, READ_KEY, updatesApp } from './updates-helpers.js';

const free = {
  format: 1,
  registry: 'plan-free',
  updatedAt: '2026-12-10T09:00:00Z',
  routes: [],
  holders: [
    { holder: 'versimo', module: 'versimo', props: { projects: 1, aiCreditsPerMonth: 100 } },
    { holder: 'status', module: 'status' },
    { holder: 'account', module: 'account' },
    { holder: 'app', module: 'app' },
  ],
};

const hex = (s: string) => createHash('sha256').update(s).digest('hex');

describe('plan records', () => {
  it('stores one record per plan, reads it back and replaces it', async () => {
    const { deploy } = await updatesApp({ bucket: null });
    assert.equal((await deploy('GET', '/plans/free')).status, 404);
    assert.deepEqual((await (await deploy('GET', '/plans')).json()).plans, []);
    const put = await deploy('PUT', '/plans/free', free);
    assert.equal(put.status, 200);
    assert.deepEqual((await put.json()).record, free);
    assert.equal((await deploy('PUT', '/plans/starter', { ...free, registry: 'plan-starter' })).status, 200);
    assert.deepEqual((await (await deploy('GET', '/plans/free')).json()).record, free);
    assert.deepEqual((await (await deploy('GET', '/plans')).json()).plans, ['free', 'starter']);
    const next = { ...free, updatedAt: '2026-12-11T00:00:00Z' };
    assert.equal((await deploy('PUT', '/plans/free', next)).status, 200);
    assert.equal((await (await deploy('GET', '/plans/free')).json()).record.updatedAt, next.updatedAt);
  });

  it('refuses a record that is invalid or named for another plan, and keeps the stored one', async () => {
    const { deploy } = await updatesApp({ bucket: null });
    await deploy('PUT', '/plans/free', free);
    const bad = await deploy('PUT', '/plans/free', { ...free, holders: [{ holder: 'Bad Name', module: 'x' }] });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /holders\[0\]\.holder must be a lower-case slug/);
    const other = await deploy('PUT', '/plans/free', { ...free, registry: 'plan-growth' });
    assert.equal(other.status, 400);
    assert.match((await other.json()).error, /registry must be plan-free/);
    assert.equal((await deploy('PUT', '/plans/Free%20Plan', free)).status, 404);
    assert.deepEqual((await (await deploy('GET', '/plans/free')).json()).record, free);
  });

  it('serves the record on the read key route in the shape it was saved, for the app to read', async () => {
    const { app, deploy, readKey } = await updatesApp({ bucket: null });
    const read = (key = readKey, name = 'plan-free') => app(new Request(`${ORIGIN}/api/records/${key}/${name}.json`));
    assert.equal((await read()).status, 404);
    await deploy('PUT', '/plans/free', free);
    const res = await read();
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), free);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal((await read(readKey, 'plan-starter')).status, 404);
    assert.equal((await read('vrk_nope' + 'x'.repeat(30))).status, 404);
    const next = { ...free, holders: free.holders.map((h) => (h.holder === 'versimo' ? { ...h, props: { projects: 3, aiCreditsPerMonth: 100 } } : h)) };
    await deploy('PUT', '/plans/free', next);
    assert.deepEqual(await (await read()).json(), next);
  });

  it('lets a module of the same name win over the plan record', async () => {
    const { app, deploy, readKey } = await updatesApp({ bucket: null });
    await deploy('PUT', '/plans/free', free);
    assert.equal((await deploy('POST', '/modules', { module: 'plan-free', current: '1.0.0' })).status, 201);
    const rec = await (await app(new Request(`${ORIGIN}/api/records/${readKey}/plan-free.json`))).json();
    assert.equal(rec.module, 'plan-free');
  });

  it('writes a registry history line for each save', async () => {
    const { deploy } = await updatesApp({ bucket: null });
    await deploy('PUT', '/plans/free', free);
    const lines = (await (await deploy('GET', '/history')).json()).history.filter((h: { action: string }) => h.action === 'registry');
    assert.equal(lines.length, 1);
    assert.equal(lines[0].module, 'registry:plan-free');
  });

  it('asks for the project change fields and keeps them out of the saved record', async () => {
    const { deploy } = await updatesApp({ bucket: null, changeSettings: async () => ({ required: ['reason'] }) });
    const refused = await deploy('PUT', '/plans/free', free);
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).error, /needs reason on every change/);
    assert.equal((await deploy('PUT', '/plans/free', { ...free, reason: 'First plan' })).status, 200);
    assert.deepEqual((await (await deploy('GET', '/plans/free')).json()).record, free);
  });

  it('purges the edge copy on a save, so a changed plan shows at once', async () => {
    const entries = new Map<string, Response>();
    const deletes: string[] = [];
    const cache = {
      async match(r: Request) {
        return entries.get(r.url)?.clone();
      },
      async put(r: Request, res: Response) {
        entries.set(r.url, res);
      },
      async delete(r: Request) {
        deletes.push(r.url);
        return entries.delete(r.url);
      },
    };
    const store = new MemoryStore();
    const project = await store.createProject('owner-1', 'Shop');
    await store.setKey('owner-1', project.id, 'read', hex(READ_KEY));
    await store.setKey('owner-1', project.id, 'deploy', hex(DEPLOY_KEY));
    const app = createApp({
      store,
      config: { issuer: 'https://idp.test', clientId: 'versimo', clientSecret: 'x', sessionSecret: 's'.repeat(40), appOrigin: ORIGIN },
      records: { cache },
    });
    const put = (body: unknown) =>
      app(new Request(`${ORIGIN}/api/deploy/plans/free`, { method: 'PUT', headers: { authorization: `Bearer ${DEPLOY_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    const read = () => app(new Request(`${ORIGIN}/api/records/${READ_KEY}/plan-free.json`));
    assert.equal((await put(free)).status, 200);
    assert.equal((await read()).headers.get('x-versimo-edge'), 'miss');
    assert.equal((await read()).headers.get('x-versimo-edge'), 'hit');
    const next = { ...free, updatedAt: '2026-12-11T00:00:00Z' };
    deletes.length = 0;
    assert.equal((await put(next)).status, 200);
    assert.deepEqual(deletes, [recordCacheUrl(ORIGIN, project.id, 'plan-free')]);
    const after = await read();
    assert.equal(after.headers.get('x-versimo-edge'), 'miss');
    assert.equal((await after.json()).updatedAt, next.updatedAt);
  });
});
