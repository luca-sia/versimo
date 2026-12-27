import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import postgres from 'postgres';

import { loadMigrations } from '../scripts/migrate.js';
import { bucketFor, resolveRegistry, type RegistryRecord } from '../../src/index.js';
import { PgStore } from '../src/pg-store.js';
import type { Store } from '../src/store.js';
import { keyPair, ORIGIN, updatesApp, verifySignature } from './updates-helpers.js';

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

let keys = 0;
const freshKey = (prefix: 'vrk_' | 'vdk_') => `${prefix}${'x'.repeat(32)}${String(++keys).padStart(8, '0')}`;

function registrySuite(name: string, makeStore?: () => Store) {
  describe(name, () => {
    async function setup(opts: { signingKey?: string } = {}) {
      const store = makeStore?.();
      const readKey = freshKey('vrk_');
      const deployKey = freshKey('vdk_');
      const u = await updatesApp({ bucket: null, store, readKey, deployKey, signingKey: opts.signingKey });
      const record = (module: string, extra: Record<string, unknown>) => u.deploy('POST', '/modules', { module, ...extra });
      assert.equal((await record('home-feed', { current: '1.0.0' })).status, 201);
      assert.equal((await record('billing', { current: '1.0.0' })).status, 201);
      assert.equal((await u.deploy('POST', '/modules/billing/draft', { version: '2.0.0' })).status, 200);
      assert.equal((await u.deploy('POST', '/modules/billing/rollout', { rollout: 50 })).status, 200);
      const read = (query = '', headers: Record<string, string> = {}) =>
        u.app(new Request(`${ORIGIN}/api/registry/${readKey}.json${query}`, { headers }));
      const readRaw = (headers: Record<string, string> = {}) =>
        u.app(new Request(`${ORIGIN}/api/registry/${readKey}/raw.json`, { headers }));
      return { ...u, read, readRaw };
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
        const store = makeStore?.();
        const u = await updatesApp({
          bucket: null,
          store,
          readKey: freshKey('vrk_'),
          deployKey: freshKey('vdk_'),
          changeSettings: async () => ({ required: ['reason', 'ticket'] }),
        });
        const refused = await u.deploy('PUT', '/registry', registry);
        assert.equal(refused.status, 400);
        assert.match((await refused.json()).error, /needs reason, ticket on every change/);
        assert.equal((await u.deploy('GET', '/registry')).status, 404);
        const put = await u.deploy('PUT', '/registry', { ...registry, reason: 'Pin help pages', ticket: 'LV-2768', environment: 'production' });
        assert.equal(put.status, 200);
        assert.deepEqual((await put.json()).registry, registry);
        assert.deepEqual((await (await u.deploy('GET', '/registry')).json()).registry, registry);
      });

      it('adds one history line per save with who, the change fields and the pins that changed', async () => {
        const { deploy } = await setup();
        const history = async () => (await (await deploy('GET', '/history')).json()).history.filter((h: { action: string }) => h.action === 'registry');
        assert.equal((await deploy('PUT', '/registry', { ...registry, reason: 'First pin', ticket: 'LV-2768' })).status, 200);
        let lines = await history();
        assert.equal(lines.length, 1);
        assert.equal(lines[0].module, 'registry:shop-app');
        assert.equal(lines[0].actor, 'deploy');
        assert.ok(lines[0].by);
        assert.ok(Date.parse(lines[0].at) > 0);
        assert.deepEqual(lines[0].detail, { change: { reason: 'First pin', ticket: 'LV-2768' }, pins: [{ holder: 'help', from: null, to: '1.0.0' }] });
        const next = { ...registry, holders: registry.holders.map((h) => (h.holder === 'help' ? { ...h, version: '1.1.0' } : h)) };
        assert.equal((await deploy('PUT', '/registry', { ...next, environment: 'production' })).status, 200);
        lines = await history();
        assert.equal(lines.length, 2);
        assert.deepEqual(lines[0].detail, { change: { environment: 'production' }, pins: [{ holder: 'help', from: '1.0.0', to: '1.1.0' }] });
        const bad = await deploy('PUT', '/registry', { ...registry, routes: [{ path: 'orders', holder: 'nope' }] });
        assert.equal(bad.status, 400);
        assert.equal((await history()).length, 2);
      });

      it('logs the pins each overlapping save really changed, even when a read is slow', async () => {
        const slow = makeStore?.();
        if (slow) return; // the Postgres run covers the store contract; a slow read is a memory store probe
        const { MemoryStore } = await import('../src/memory-store.js');
        const store = new MemoryStore();
        const read = store.getRegistry.bind(store);
        store.getRegistry = async (id: string) => {
          const found = await read(id);
          await new Promise((r) => setTimeout(r, 20));
          return found;
        };
        const keyed = await updatesApp({ bucket: null, store, readKey: freshKey('vrk_'), deployKey: freshKey('vdk_') });
        assert.equal((await keyed.deploy('POST', '/modules', { module: 'help-pages', current: '1.0.0' })).status, 201);
        const pin = (version: string) => ({ ...registry, routes: [], holders: [{ holder: 'help', module: 'help-pages', version }] });
        assert.equal((await keyed.deploy('PUT', '/registry', pin('1.0.0'))).status, 200);
        await Promise.all([keyed.deploy('PUT', '/registry', pin('1.1.0')), keyed.deploy('PUT', '/registry', pin('1.2.0'))]);
        const lines = ((await (await keyed.deploy('GET', '/history')).json()).history as { action: string; detail: { pins: { from: string | null; to: string }[] } }[])
          .filter((h) => h.action === 'registry')
          .reverse();
        assert.equal(lines.length, 3);
        assert.equal(lines[1]!.detail.pins[0]!.from, '1.0.0');
        assert.equal(lines[2]!.detail.pins[0]!.from, lines[1]!.detail.pins[0]!.to);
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
        const { deploy, read, app, readKey } = await setup();
        await deploy('PUT', '/registry', registry);
        const first = await read('?user=u-1');
        const etag = first.headers.get('etag')!;
        assert.ok(etag);
        const again = await app(new Request(`${ORIGIN}/api/registry/${readKey}.json?user=u-1`, { headers: { 'if-none-match': etag } }));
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
        const { read, app, deploy, readKey } = await setup();
        assert.equal((await read()).status, 404);
        await deploy('PUT', '/registry', registry);
        const bad = await app(new Request(`${ORIGIN}/api/registry/vrk_${'x'.repeat(40)}.json`));
        assert.equal(bad.status, 404);
        assert.equal((await read(`?user=${'a'.repeat(300)}`)).status, 400);
        const pre = await app(new Request(`${ORIGIN}/api/registry/${readKey}.json`, { method: 'OPTIONS' }));
        assert.equal(pre.status, 204);
      });

      it('keeps one project registry away from another project', async () => {
        const a = await setup();
        await a.deploy('PUT', '/registry', registry);
        const other = await setup();
        assert.equal((await other.read()).status, 404);
      });

      it('signs the filled answer with the update key so an app can check it came from Versimo', async () => {
        const { publicKey, privateKey } = keyPair();
        const { deploy, read } = await setup({ signingKey: privateKey });
        await deploy('PUT', '/registry', registry);
        const res = await read('?user=u-1');
        assert.equal(res.status, 200);
        assert.match(res.headers.get('access-control-expose-headers') ?? '', /x-versimo-signature/);
        const body = await res.text();
        const sig = res.headers.get('x-versimo-signature');
        assert.ok(sig);
        assert.equal(verifySignature(publicKey, sig, body), true);
        assert.equal(verifySignature(publicKey, sig, body.replace('shop-app', 'evil-app')), false);
      });

      it('serves the filled answer unsigned when no signing key is set or the key is unusable', async () => {
        for (const signingKey of [undefined, 'not a pem key']) {
          const { deploy, read } = await setup({ signingKey });
          await deploy('PUT', '/registry', registry);
          const res = await read('?user=u-1');
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-versimo-signature'), null);
          assert.equal((await res.json()).registry, 'shop-app');
        }
      });
    });

    describe('raw registry route', () => {
      it('returns the raw record so native apps can resolve it with available', async () => {
        const { deploy, readRaw, store, project } = await setup();
        await deploy('PUT', '/registry', registry);
        const res = await readRaw();
        assert.equal(res.status, 200);
        const raw = (await res.json()) as RegistryRecord;
        assert.deepEqual(raw, registry);
        assert.equal(raw.holders.find((h) => h.holder === 'order')!.version, undefined);
        const modules = await store.listModules(project.id);
        const inside = ['u-1', 'u-2', 'u-3', 'u-4', 'u-5', 'u-6'].find((u) => bucketFor('billing', u) < 50)!;
        const filled = resolveRegistry(raw, modules, { userId: inside, available: { billing: ['1.0.0'] } });
        assert.deepEqual(
          filled.find((h) => h.holder === 'order'),
          { holder: 'order', module: 'billing', version: '1.0.0', channel: 'current', reason: 'FALLBACK', props: { layout: 'detail' } },
        );
      });

      it('sends a strong ETag, answers 304, and exposes the signature header', async () => {
        const { deploy, readRaw, app, readKey } = await setup();
        await deploy('PUT', '/registry', registry);
        const first = await readRaw();
        assert.equal(first.status, 200);
        assert.match(first.headers.get('cache-control') ?? '', /public, max-age=15/);
        assert.equal(first.headers.get('access-control-allow-origin'), '*');
        assert.match(first.headers.get('access-control-expose-headers') ?? '', /etag/);
        assert.match(first.headers.get('access-control-expose-headers') ?? '', /x-versimo-signature/);
        const etag = first.headers.get('etag')!;
        assert.ok(etag);
        const again = await app(new Request(`${ORIGIN}/api/registry/${readKey}/raw.json`, { headers: { 'if-none-match': etag } }));
        assert.equal(again.status, 304);
        await deploy('PUT', '/registry', { ...registry, updatedAt: '2026-05-01T00:00:00Z' });
        assert.notEqual((await readRaw()).headers.get('etag'), etag);
      });

      it('signs the raw record body when the update key is set', async () => {
        const { publicKey, privateKey } = keyPair();
        const { deploy, readRaw } = await setup({ signingKey: privateKey });
        await deploy('PUT', '/registry', registry);
        const res = await readRaw();
        assert.equal(res.status, 200);
        const body = await res.text();
        const sig = res.headers.get('x-versimo-signature');
        assert.ok(sig);
        assert.equal(verifySignature(publicKey, sig, body), true);
        assert.equal(verifySignature(publicKey, sig, body.replace('shop-app', 'evil-app')), false);
      });

      it('answers 404 for a bad key or no registry and answers preflight', async () => {
        const { deploy, readRaw, app, readKey } = await setup();
        assert.equal((await readRaw()).status, 404);
        await deploy('PUT', '/registry', registry);
        const bad = await app(new Request(`${ORIGIN}/api/registry/vrk_${'x'.repeat(40)}/raw.json`));
        assert.equal(bad.status, 404);
        const pre = await app(new Request(`${ORIGIN}/api/registry/${readKey}/raw.json`, { method: 'OPTIONS' }));
        assert.equal(pre.status, 204);
      });
    });
  });
}

registrySuite('memory store');

// Runs when DATABASE_URL points at an empty Postgres. CI starts Postgres 18 for it.
const url = process.env.DATABASE_URL;
if (url) {
  // Its own database, because store.test.ts runs at the same time and the migrations make a schema of their own.
  const database = 'versimo_registry_routes_test';
  const own = new URL(url);
  own.pathname = `/${database}`;
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  const sql = postgres(own.href, { onnotice: () => {} });
  before(async () => {
    await admin.unsafe(`drop database if exists ${database}`);
    await admin.unsafe(`create database ${database}`);
    const one = postgres(own.href, { max: 1, onnotice: () => {} });
    for (const m of loadMigrations(fileURLToPath(new URL('../migrations/', import.meta.url)))) {
      await one.unsafe(m.sql).simple();
    }
    await one.end();
  });
  after(async () => {
    await sql.end();
    await admin.unsafe(`drop database if exists ${database}`);
    await admin.end();
  });
  registrySuite('postgres store', () => new PgStore(sql));
}
