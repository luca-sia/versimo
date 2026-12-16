import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { bucketFor, resolveRegistry, type RegistryRecord } from '../../src/index.js';
import { ORIGIN, READ_KEY, updatesApp } from './updates-helpers.js';

const registry: RegistryRecord = {
  format: 1,
  registry: 'shop-app',
  updatedAt: '2026-03-12T09:30:00Z',
  routes: [
    { path: '/', holder: 'home' },
    { path: '/orders/:id', holder: 'order' },
    { path: '/help/*', holder: 'help' },
  ],
  holders: [
    { holder: 'home', module: 'home-feed' },
    { holder: 'order', module: 'billing', props: { layout: 'detail' } },
    { holder: 'help', module: 'help-pages', version: '1.0.0' },
  ],
};

async function setup() {
  const u = await updatesApp({ bucket: null });
  const record = (module: string, extra: Record<string, unknown>) => u.deploy('POST', '/modules', { module, ...extra });
  assert.equal((await record('home-feed', { current: '1.0.0' })).status, 201);
  assert.equal((await record('billing', { current: '1.0.0' })).status, 201);
  assert.equal((await u.deploy('POST', '/modules/billing/draft', { version: '2.0.0' })).status, 200);
  assert.equal((await u.deploy('POST', '/modules/billing/rollout', { rollout: 50 })).status, 200);
  const read = (query = '', headers: Record<string, string> = {}) =>
    u.app(new Request(`${ORIGIN}/api/registry/${READ_KEY}.json${query}`, { headers }));
  return { ...u, read };
}

describe('registry deploy routes', () => {
  it('stores a registry, reads it back and replaces it', async () => {
    const { deploy } = await setup();
    assert.equal((await deploy('GET', '/registry')).status, 404);
    const put = await deploy('PUT', '/registry', registry);
    assert.equal(put.status, 200);
    assert.deepEqual((await put.json()).registry, registry);
    assert.deepEqual((await (await deploy('GET', '/registry')).json()).registry, registry);
    const next = { ...registry, updatedAt: '2026-04-01T00:00:00Z' };
    assert.equal((await deploy('PUT', '/registry', next)).status, 200);
    assert.equal((await (await deploy('GET', '/registry')).json()).registry.updatedAt, next.updatedAt);
  });

  it('refuses an invalid registry with the reasons and keeps the stored one', async () => {
    const { deploy } = await setup();
    await deploy('PUT', '/registry', registry);
    const bad = await deploy('PUT', '/registry', { ...registry, routes: [{ path: 'orders', holder: 'nope' }] });
    assert.equal(bad.status, 400);
    const { error } = await bad.json();
    assert.match(error, /routes\[0\]\.path must start with \//);
    assert.match(error, /must name one of holders/);
    assert.deepEqual((await (await deploy('GET', '/registry')).json()).registry, registry);
  });

  it('asks for the project\'s change fields and keeps them out of the saved record', async () => {
    const { deploy } = await updatesApp({ bucket: null, changeSettings: async () => ({ required: ['reason', 'ticket'] }) });
    const refused = await deploy('PUT', '/registry', registry);
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).error, /needs reason, ticket on every change/);
    assert.equal((await deploy('GET', '/registry')).status, 404);
    const put = await deploy('PUT', '/registry', { ...registry, reason: 'Pin help pages', ticket: 'LV-2768', environment: 'production' });
    assert.equal(put.status, 200);
    assert.deepEqual((await put.json()).registry, registry);
    assert.deepEqual((await (await deploy('GET', '/registry')).json()).registry, registry);
  });

  it('needs a deploy key', async () => {
    const { app } = await setup();
    const res = await app(new Request(`${ORIGIN}/api/deploy/registry`, { method: 'PUT', body: JSON.stringify(registry) }));
    assert.equal(res.status, 401);
  });
});

describe('public registry route', () => {
  it('fills every holder for one user the way resolveRegistry does', async () => {
    const { deploy, read, store, project } = await setup();
    await deploy('PUT', '/registry', registry);
    const modules = await store.listModules(project.id);
    // One user in the 50 percent rollout of billing and one outside it.
    const users = ['u-1', 'u-2', 'u-3', 'u-4', 'u-5', 'u-6'];
    const inside = users.find((u) => bucketFor('billing', u) < 50)!;
    const outside = users.find((u) => bucketFor('billing', u) >= 50)!;
    assert.ok(inside && outside);
    for (const [user, version] of [[inside, '2.0.0'], [outside, '1.0.0']] as const) {
      const res = await read(`?user=${user}`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(body.holders, resolveRegistry(registry, modules, { userId: user }));
      assert.equal(body.holders.find((h: { holder: string }) => h.holder === 'order').version, version);
      assert.deepEqual(body.routes, registry.routes);
      assert.equal(body.registry, 'shop-app');
    }
  });

  it('reads the user from the versimo-user-id header and lets the query win', async () => {
    const { deploy, read } = await setup();
    await deploy('PUT', '/registry', registry);
    const inside = ['u-1', 'u-2', 'u-3', 'u-4', 'u-5', 'u-6'].find((u) => bucketFor('billing', u) < 50)!;
    const viaHeader = await (await read('', { 'versimo-user-id': inside })).json();
    const viaQuery = await (await read(`?user=${inside}`, { 'versimo-user-id': 'someone-else' })).json();
    assert.deepEqual(viaHeader.holders, viaQuery.holders);
  });

  it('gives a user with no id the stable channel and says the answer is per user', async () => {
    const { deploy, read } = await setup();
    await deploy('PUT', '/registry', registry);
    const res = await read();
    const body = await res.json();
    assert.equal(body.holders.find((h: { holder: string }) => h.holder === 'order').version, '1.0.0');
    assert.match(res.headers.get('cache-control') ?? '', /private/);
    assert.match(res.headers.get('vary') ?? '', /versimo-user-id/i);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
  });

  it('matches a path when asked', async () => {
    const { deploy, read } = await setup();
    await deploy('PUT', '/registry', registry);
    const hit = await (await read('?path=/orders/42%3Ftab=items')).json();
    assert.deepEqual(hit.match, { holder: 'order', params: { id: '42' } });
    const miss = await (await read('?path=/nowhere')).json();
    assert.equal(miss.match, null);
    assert.equal('match' in (await (await read()).json()), false);
  });

  it('sends 304 for the same answer and a new ETag when the user or registry changes', async () => {
    const { deploy, read, app } = await setup();
    await deploy('PUT', '/registry', registry);
    const first = await read('?user=u-1');
    const etag = first.headers.get('etag')!;
    assert.ok(etag);
    const again = await app(new Request(`${ORIGIN}/api/registry/${READ_KEY}.json?user=u-1`, { headers: { 'if-none-match': etag } }));
    assert.equal(again.status, 304);
    await deploy('PUT', '/registry', { ...registry, updatedAt: '2026-05-01T00:00:00Z' });
    assert.notEqual((await read('?user=u-1')).headers.get('etag'), etag);
  });

  it('treats only a bare * as any ETag, not a * inside a quoted tag', async () => {
    const { deploy, read } = await setup();
    await deploy('PUT', '/registry', registry);
    const etag = (await read('?user=u-1')).headers.get('etag')!;
    assert.equal((await read('?user=u-1', { 'if-none-match': '"x,*,y"' })).status, 200);
    assert.equal((await read('?user=u-1', { 'if-none-match': '"x", "*"' })).status, 200);
    assert.equal((await read('?user=u-1', { 'if-none-match': `"x,y", W/${etag}` })).status, 304);
    assert.equal((await read('?user=u-1', { 'if-none-match': ' * ' })).status, 304);
  });

  it('answers 404 for a bad key or no registry, 400 for a malformed user, and answers preflight', async () => {
    const { read, app, deploy } = await setup();
    assert.equal((await read()).status, 404);
    await deploy('PUT', '/registry', registry);
    const bad = await app(new Request(`${ORIGIN}/api/registry/vrk_${'x'.repeat(40)}.json`));
    assert.equal(bad.status, 404);
    assert.equal((await read(`?user=${'a'.repeat(300)}`)).status, 400);
    const pre = await app(new Request(`${ORIGIN}/api/registry/${READ_KEY}.json`, { method: 'OPTIONS' }));
    assert.equal(pre.status, 204);
  });

  it('keeps one project registry away from another project', async () => {
    const a = await setup();
    await a.deploy('PUT', '/registry', registry);
    const other = await setup();
    assert.equal((await other.read()).status, 404);
  });
});
