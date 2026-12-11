import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildRuntimeFile,
  createRuntime,
  matchRoute,
  resolveRegistry,
  validateRegistry,
  type RegistryRecord,
} from '../src/index.js';
import { makeRecord } from './helpers.js';

const readJson = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const example = (): RegistryRecord => readJson('../schema/examples/registry.json');
const vectors = readJson('../spec/vectors.json');

const shop = (o: Partial<RegistryRecord> = {}): RegistryRecord => ({
  format: 1,
  registry: 'shop-app',
  updatedAt: new Date().toISOString(),
  routes: [
    { path: '/', holder: 'home' },
    { path: '/orders/:id', holder: 'order' },
  ],
  holders: [
    { holder: 'home', module: 'home-feed' },
    { holder: 'order', module: 'billing', props: { layout: 'detail' } },
  ],
  ...o,
});

test('the shipped registry example passes validation', () => {
  assert.deepEqual(validateRegistry(example()), { ok: true, errors: [] });
});

test('a registry dated now passes validation', () => {
  assert.deepEqual(validateRegistry(shop()), { ok: true, errors: [] });
});

test('validateRegistry never throws on odd input', () => {
  for (const v of [undefined, 1, 'x', true, [], {}, { routes: [null], holders: [null] }]) {
    assert.equal(validateRegistry(v).ok, false);
  }
});

test('validateRegistry explains a bad route path', () => {
  const r = validateRegistry(shop({ routes: [{ path: '/a/*/b', holder: 'home' }] }));
  assert.deepEqual(r.errors, ['routes[0].path may use * only as the last segment']);
  const twice = validateRegistry(shop({ routes: [{ path: '/a/:id/:id', holder: 'home' }] }));
  assert.deepEqual(twice.errors, ['routes[0].path names :id twice']);
});

test('validateRegistry needs every route holder listed in holders', () => {
  const r = validateRegistry(shop({ routes: [{ path: '/cart', holder: 'cart' }] }));
  assert.deepEqual(r.errors, ['routes[0].holder must name one of holders']);
});

test('the schema path pattern agrees with the validator on every vector path', () => {
  const schema = readJson('../schema/registry-record.schema.json');
  const pattern = new RegExp(schema.properties.routes.items.properties.path.pattern);
  const paths = new Set<string>();
  for (const c of [...vectors.registryValidation, ...vectors.registryRoute]) {
    for (const r of Array.isArray(c.registry?.routes) ? c.registry.routes : []) {
      if (typeof r?.path === 'string') paths.add(r.path);
    }
  }
  assert.ok(paths.size >= 15);
  for (const path of paths) {
    const alone = validateRegistry(shop({ routes: [{ path, holder: 'home' }] }));
    const syntaxOk = !alone.errors.some((e) => e.startsWith('routes[0].path') && !e.endsWith('must be unique'));
    const repeatsParam = /(:[A-Za-z][A-Za-z0-9_]*)\/(?:.*\/)?\1(?:\/|$)/.test(path);
    assert.equal(pattern.test(path) && !repeatsParam, syntaxOk, path);
  }
});

test('matchRoute keeps raw params and ignores the query', () => {
  assert.deepEqual(matchRoute(shop(), '/orders/a%2Fb?tab=1'), { holder: 'order', params: { id: 'a%2Fb' } });
});

test('matchRoute returns null for paths outside the registry', () => {
  assert.equal(matchRoute(shop(), '/orders'), null);
  assert.equal(matchRoute(shop(), 'https://example.test/orders/1'), null);
});

test('resolveRegistry hands props through and gives an empty object when there are none', () => {
  const filled = resolveRegistry(shop(), [makeRecord({ module: 'billing' }), makeRecord({ module: 'home-feed' })]);
  assert.deepEqual(filled.map((h) => h.props), [{}, { layout: 'detail' }]);
});

test('resolveRegistry reads the same bucket as resolve for each module', () => {
  const billing = makeRecord({ module: 'billing', rollout: 50 });
  const users = Array.from({ length: 40 }, (_, i) => `user-${i}`);
  const onNext = users.filter((userId) => resolveRegistry(shop(), [billing], { userId })[1]?.channel === 'next');
  assert.ok(onNext.length > 5 && onNext.length < 35);
  for (const userId of onNext) {
    assert.equal(resolveRegistry(shop(), [billing], { userId })[1]?.version, billing.next);
  }
});

test('a native app only gets versions it ships', () => {
  const billing = makeRecord({ module: 'billing', rollout: 100 });
  const [, order] = resolveRegistry(shop(), [billing], { userId: 'u1', available: { billing: [billing.current] } });
  assert.deepEqual([order?.version, order?.channel, order?.reason], [billing.current, 'current', 'FALLBACK']);
});

test('an app flow: runtime records, registry, route, filled holder', async () => {
  const now = Date.now();
  const updatedAt = new Date(now).toISOString();
  const file = buildRuntimeFile('shop', [
    makeRecord({ module: 'billing', updatedAt, rollout: 0, next: null }),
    makeRecord({ module: 'home-feed', updatedAt, rollout: 0, next: null }),
  ]);
  const runtime = createRuntime({
    source: async () => ({ status: 'changed', file, etag: '"r1"' }),
    storage: false,
    now: () => now,
  });
  await runtime.ready();
  const registry = shop({ updatedAt });
  assert.equal(validateRegistry(registry).ok, true);
  const match = matchRoute(registry, '/orders/42');
  assert.deepEqual(match, { holder: 'order', params: { id: '42' } });
  const records = await Promise.all(registry.holders.map((h) => runtime.record(h.module)));
  const filled = resolveRegistry(registry, records.filter((r) => r !== null), { userId: 'user-7' });
  const screen = filled.find((h) => h.holder === match?.holder);
  assert.deepEqual(screen, {
    holder: 'order',
    module: 'billing',
    version: file.modules.find((m) => m.module === 'billing')?.current,
    channel: 'current',
    reason: 'DEFAULT',
    props: { layout: 'detail' },
  });
});

test('a holder whose module is missing from the runtime file stays empty', async () => {
  const now = Date.now();
  const file = buildRuntimeFile('shop', [makeRecord({ module: 'billing', updatedAt: new Date(now).toISOString() })]);
  const runtime = createRuntime({ source: async () => ({ status: 'changed', file, etag: '"r1"' }), storage: false, now: () => now });
  await runtime.ready();
  const records = (await Promise.all(['home-feed', 'billing'].map((m) => runtime.record(m)))).filter((r) => r !== null);
  const [home] = resolveRegistry(shop(), records, { userId: 'u' });
  assert.deepEqual([home?.version, home?.reason], [null, 'NO_RECORD']);
});
