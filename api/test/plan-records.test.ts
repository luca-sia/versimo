import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { describe, it } from 'node:test';

import { createApp, type Config } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';
import { recordCacheUrl } from '../src/records-edge.js';
import { sign } from '../src/session.js';
import { fakeIdp, ISSUER } from './idp.js';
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

  /** A signed in owner of a project with both keys, on an app whose record cache notes what it drops. */
  async function cached() {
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
    const idp = fakeIdp('test-user', 'Test User');
    const store = new MemoryStore();
    const user = await store.upsertUser({ issuer: ISSUER, subject: 'test-user', email: 't@example.com', name: 'Test User' });
    const project = await store.createProject(user.id, 'Shop');
    await store.setKey(user.id, project.id, 'read', hex(READ_KEY));
    await store.setKey(user.id, project.id, 'deploy', hex(DEPLOY_KEY));
    const config: Config = {
      issuer: ISSUER,
      clientId: 'versimo',
      clientSecret: 'x',
      sessionSecret: 's'.repeat(40),
      appOrigin: ORIGIN,
      github: { appId: '1', slug: 'versimo', privateKey: 'unused', webhookSecret: 'hook-secret', clientId: 'gh', clientSecret: 'gh-secret' },
    };
    const app = createApp({ store, config, fetch: idp.fetch, records: { cache } });
    const put = (body: unknown) =>
      app(new Request(`${ORIGIN}/api/deploy/plans/free`, { method: 'PUT', headers: { authorization: `Bearer ${DEPLOY_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    const read = () => app(new Request(`${ORIGIN}/api/records/${READ_KEY}/plan-free.json`));
    const planUrl = recordCacheUrl(ORIGIN, project.id, 'plan-free');
    return { app, idp, store, user, project, config, put, read, deletes, planUrl };
  }

  it('purges the edge copy when the project is deleted', async () => {
    const { app, user, project, config, put, read, deletes, planUrl } = await cached();
    await put(free);
    await read();
    deletes.length = 0;
    const token = await sign({ uid: user.id, name: 'Test User', email: 't@example.com' }, config.sessionSecret, 3600);
    const res = await app(new Request(`${ORIGIN}/api/projects/${project.id}`, { method: 'DELETE', headers: { cookie: `versimo_session=${token}`, origin: ORIGIN } }));
    assert.equal(res.status, 204);
    assert.deepEqual(deletes, [planUrl]);
  });

  it('purges the edge copy when the account is erased', async () => {
    const { app, idp, put, read, deletes, planUrl } = await cached();
    await put(free);
    await read();
    deletes.length = 0;
    const body = new URLSearchParams({ account_data_token: await idp.accountDataToken('erase') }).toString();
    const res = await app(new Request(`${ORIGIN}/api/auth/account-data`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }));
    assert.deepEqual(await res.json(), { status: 'erased' });
    assert.deepEqual(deletes, [planUrl]);
  });

  it('purges the cached plan when a GitHub tag creates a module of its name', async () => {
    const { app, store, user, project, put, read, deletes, planUrl } = await cached();
    await store.setGithub(user.id, project.id, { installationId: 5, repo: 'acme/shop' });
    await put(free);
    assert.deepEqual(await (await read()).json(), free);
    deletes.length = 0;
    const raw = JSON.stringify({ ref_type: 'tag', ref: 'plan-free/v1.0.0', installation: { id: 5 }, repository: { full_name: 'acme/shop' } });
    const signature = `sha256=${createHmac('sha256', 'hook-secret').update(raw).digest('hex')}`;
    const res = await app(new Request(`${ORIGIN}/api/github/webhook`, { method: 'POST', headers: { 'x-github-event': 'create', 'x-hub-signature-256': signature }, body: raw }));
    assert.equal((await res.json()).projects, 1);
    assert.deepEqual(deletes, [planUrl]);
    assert.equal((await (await read()).json()).module, 'plan-free');
  });

  it('purges the edge copy on a save, so a changed plan shows at once', async () => {
    const { put, read, deletes, planUrl } = await cached();
    assert.equal((await put(free)).status, 200);
    assert.equal((await read()).headers.get('x-versimo-edge'), 'miss');
    assert.equal((await read()).headers.get('x-versimo-edge'), 'hit');
    const next = { ...free, updatedAt: '2026-12-11T00:00:00Z' };
    deletes.length = 0;
    assert.equal((await put(next)).status, 200);
    assert.deepEqual(deletes, [planUrl]);
    const after = await read();
    assert.equal(after.headers.get('x-versimo-edge'), 'miss');
    assert.equal((await after.json()).updatedAt, next.updatedAt);
  });
});
