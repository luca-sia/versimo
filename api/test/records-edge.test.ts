import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';
import { purgeVia, RECORD_EDGE_TTL, recordCacheUrl } from '../src/records-edge.js';
import { keyPair, ORIGIN, READ_KEY, DEPLOY_KEY, verifySignature } from './updates-helpers.js';
import { createHash } from 'node:crypto';
import { fakeIdp, goodCode, ISSUER } from './idp.js';

const SESSION_CONFIG = {
  issuer: ISSUER,
  clientId: 'versimo',
  clientSecret: 'client secret:+/',
  sessionSecret: 'a-session-secret-that-is-long-enough-1234',
  appOrigin: 'https://versimo.test',
};

const hex = (s: string) => createHash('sha256').update(s).digest('hex');

/** An edge cache that counts hits, like the Workers cache in one data centre. */
class Edge {
  readonly entries = new Map<string, Response>();
  matches = 0;
  deletes: string[] = [];
  async match(request: Request) {
    const hit = this.entries.get(request.url)?.clone();
    if (hit) this.matches++;
    return hit;
  }
  async put(request: Request, response: Response) {
    this.entries.set(request.url, response);
  }
  async delete(request: Request) {
    this.deletes.push(request.url);
    return this.entries.delete(request.url);
  }
}

async function setUp(opts: { signingKey?: string; purge?: (urls: string[]) => Promise<void>; edge?: Edge | null } = {}) {
  const store = new MemoryStore();
  const project = await store.createProject('owner-1', 'Shop');
  await store.setKey('owner-1', project.id, 'read', hex(READ_KEY));
  await store.setKey('owner-1', project.id, 'deploy', hex(DEPLOY_KEY));
  const edge = opts.edge === null ? undefined : (opts.edge ?? new Edge());
  const app = createApp({
    store,
    config: { issuer: 'https://idp.test', clientId: 'versimo', clientSecret: 'x', sessionSecret: 's'.repeat(40), appOrigin: ORIGIN },
    records: edge ? { cache: edge, signingKey: opts.signingKey, purge: opts.purge } : undefined,
  });
  const deploy = (method: string, path: string, body?: unknown) =>
    app(
      new Request(`${ORIGIN}/api/deploy${path}`, {
        method,
        headers: { authorization: `Bearer ${DEPLOY_KEY}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  const record = (key = READ_KEY, module = 'billing') => app(new Request(`${ORIGIN}/api/records/${key}/${module}.json`));
  assert.equal((await deploy('POST', '/modules', { module: 'billing', current: '2.4.0', last: '2.3.1' })).status, 201);
  return { app, store, project, edge: edge as Edge, deploy, record };
}

describe('record edge cache', () => {
  it('serves the second read from the edge without reading the modules again', async () => {
    const { record, edge, store } = await setUp();
    const first = await record();
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-versimo-edge'), 'miss');
    let reads = 0;
    const list = store.listModules.bind(store);
    store.listModules = async (id: string) => (reads++, list(id));
    const second = await record();
    assert.equal(second.status, 200);
    assert.equal(second.headers.get('x-versimo-edge'), 'hit');
    assert.equal(reads, 0);
    assert.equal(edge.matches, 1);
    assert.deepEqual(await second.json(), await first.json());
  });

  it('keeps the app facing headers: 15 seconds in the browser, open CORS, no cookies', async () => {
    const { record } = await setUp();
    for (const res of [await record(), await record()]) {
      assert.match(res.headers.get('cache-control')!, /public, max-age=15/);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(res.headers.get('access-control-expose-headers'), 'x-versimo-signature, x-versimo-edge');
      assert.deepEqual(res.headers.getSetCookie(), []);
    }
  });

  it('keys the edge entry by project and module, never by the read key', async () => {
    const { record, edge, project } = await setUp();
    await record();
    const keys = [...edge.entries.keys()];
    assert.deepEqual(keys, [recordCacheUrl(ORIGIN, project.id, 'billing')]);
    assert.ok(!keys[0]!.includes(READ_KEY));
  });

  it('answers a wrong or rotated read key 404 even when the edge holds the record', async () => {
    const { record, app, store, project } = await setUp();
    assert.equal((await record()).status, 200);
    assert.equal((await record()).status, 200);
    assert.equal((await record('vrk_wrong' + 'x'.repeat(30))).status, 404);
    await store.setKey('owner-1', project.id, 'read', hex('vrk_' + 'n'.repeat(40)));
    assert.equal((await record()).status, 404);
    assert.equal((await app(new Request(`${ORIGIN}/api/records/${READ_KEY}/nope.json`))).status, 404);
  });

  it('never caches a miss', async () => {
    const { record, edge } = await setUp();
    assert.equal((await record(READ_KEY, 'nope')).status, 404);
    assert.equal(edge.entries.size, 0);
  });

  for (const [action, body] of [
    ['draft', { version: '2.5.0' }],
    ['rollout', { rollout: 25 }],
  ] as const) {
    it(`purges the module on ${action}, so the next read is fresh`, async () => {
      const { record, deploy, edge, project } = await setUp();
      if (action === 'rollout') assert.equal((await deploy('POST', '/modules/billing/draft', { version: '2.5.0' })).status, 200);
      await record();
      edge.deletes.length = 0;
      assert.equal((await deploy('POST', `/modules/billing/${action}`, body)).status, 200);
      assert.deepEqual(edge.deletes, [recordCacheUrl(ORIGIN, project.id, 'billing')]);
      const after = await record();
      assert.equal(after.headers.get('x-versimo-edge'), 'miss');
      const rec = await after.json();
      assert.equal(rec.next, '2.5.0');
      if (action === 'rollout') assert.equal(rec.rollout, 25);
    });
  }

  it('purges on promote and rollback and shows the new current version at once', async () => {
    const { record, deploy } = await setUp();
    await deploy('POST', '/modules/billing/draft', { version: '2.5.0' });
    await deploy('POST', '/modules/billing/rollout', { rollout: 100 });
    assert.equal((await (await record()).json()).current, '2.4.0');
    { const r = await deploy('POST', '/modules/billing/promote', {}); assert.equal(r.status, 200, await r.clone().text()); }
    assert.equal((await (await record()).json()).current, '2.5.0');
    assert.equal((await deploy('POST', '/modules/billing/rollback', {})).status, 200);
    assert.equal((await (await record()).json()).current, '2.4.0');
  });

  it('does not purge other modules', async () => {
    const { record, deploy, edge } = await setUp();
    await deploy('POST', '/modules', { module: 'search', current: '1.0.0' });
    await record();
    await record(READ_KEY, 'search');
    assert.equal(edge.entries.size, 2);
    await deploy('POST', '/modules/billing/draft', { version: '2.5.0' });
    assert.equal(edge.entries.size, 1);
    assert.equal((await record(READ_KEY, 'search')).headers.get('x-versimo-edge'), 'hit');
  });

  it('purges every module of a deleted project', async () => {
    const edge = new Edge();
    const app = createApp({ store: new MemoryStore(), config: SESSION_CONFIG, fetch: fakeIdp().fetch, records: { cache: edge } });
    const start = await app(new Request(`${SESSION_CONFIG.appOrigin}/api/auth/login`));
    const target = new URL(start.headers.get('location')!);
    const signInCookie = /versimo_signin=([^;]+)/.exec(start.headers.getSetCookie()[0]!)![1];
    const back = await app(
      new Request(`${SESSION_CONFIG.appOrigin}/app/callback?code=${goodCode(target)}&state=${target.searchParams.get('state')}`, {
        headers: { cookie: `versimo_signin=${signInCookie}` },
      }),
    );
    const session = `versimo_session=${/versimo_session=([^;]+)/.exec(back.headers.getSetCookie().join(';'))![1]}`;
    const call = (method: string, path: string, body?: unknown) =>
      app(
        new Request(SESSION_CONFIG.appOrigin + path, {
          method,
          headers: { cookie: session, origin: SESSION_CONFIG.appOrigin, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
    const { project } = (await (await call('POST', '/api/projects', { name: 'Shop' })).json()) as { project: { id: string } };
    await call('POST', `/api/projects/${project.id}/modules`, { module: 'billing', current: '1.0.0' });
    await call('POST', `/api/projects/${project.id}/modules`, { module: 'search', current: '1.0.0' });
    const { readKey } = (await (await call('POST', `/api/projects/${project.id}/read-key`)).json()) as { readKey: string };
    for (const m of ['billing', 'search']) await app(new Request(`${SESSION_CONFIG.appOrigin}/api/records/${readKey}/${m}.json`));
    assert.equal(edge.entries.size, 2);
    assert.equal((await call('DELETE', `/api/projects/${project.id}`)).status, 204);
    assert.equal(edge.entries.size, 0);
  });

  it('asks the global purge hook for the same URL, and a failing hook never fails the change', async () => {
    const purged: string[][] = [];
    const ok = await setUp({ purge: async (urls) => void purged.push(urls) });
    await ok.record();
    purged.length = 0;
    await ok.deploy('POST', '/modules/billing/draft', { version: '2.5.0' });
    assert.deepEqual(purged, [[recordCacheUrl(ORIGIN, ok.project.id, 'billing')]]);
    const bad = await setUp({ purge: async () => Promise.reject(new Error('cloudflare down')) });
    await bad.record();
    assert.equal((await bad.deploy('POST', '/modules/billing/draft', { version: '2.5.0' })).status, 200);
  });

  it('does not purge when the change fails', async () => {
    const { record, deploy, edge } = await setUp();
    await record();
    assert.equal((await deploy('POST', '/modules/billing/promote')).status >= 400, true);
    assert.equal(edge.entries.size, 1);
  });

  it('bounds how long a data centre that missed the purge can serve a stale record', async () => {
    const { record, edge } = await setUp();
    await record();
    const stored = [...edge.entries.values()][0]!;
    assert.match(stored.headers.get('cache-control')!, new RegExp(`s-maxage=${RECORD_EDGE_TTL}`));
    assert.ok(RECORD_EDGE_TTL <= 60);
  });

  it('works unchanged with no edge cache', async () => {
    const { record } = await setUp({ edge: null });
    const res = await record();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-versimo-edge'), null);
  });
});

describe('signed records', () => {
  it('signs the body when a signing key is set, and the signature verifies', async () => {
    const { publicKey, privateKey } = keyPair();
    const { record } = await setUp({ signingKey: privateKey });
    for (const res of [await record(), await record()]) {
      const sig = res.headers.get('x-versimo-signature');
      assert.ok(sig);
      assert.ok(verifySignature(publicKey, sig, await res.text()));
    }
  });

  it('a signature does not verify against another record body', async () => {
    const { publicKey, privateKey } = keyPair();
    const { record } = await setUp({ signingKey: privateKey });
    const res = await record();
    const sig = res.headers.get('x-versimo-signature');
    assert.equal(verifySignature(publicKey, sig, (await res.text()).replace('2.4.0', '9.9.9')), false);
  });

  it('sends no signature header when no key is set', async () => {
    const { record } = await setUp();
    assert.equal((await record()).headers.get('x-versimo-signature'), null);
  });

  it('serves the record unsigned, not a 500, when the signing key is unusable', async () => {
    const { record, edge } = await setUp({ signingKey: 'not a pem key' });
    for (const expected of ['miss', 'hit']) {
      const res = await record();
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-versimo-signature'), null);
      assert.equal(res.headers.get('x-versimo-edge'), expected);
      assert.equal((await res.json()).module, 'billing');
    }
    assert.equal(edge.entries.size, 1);
  });

  it('signs a fresh record after a change, not the cached one', async () => {
    const { publicKey, privateKey } = keyPair();
    const { record, deploy } = await setUp({ signingKey: privateKey });
    await record();
    await deploy('POST', '/modules/billing/draft', { version: '2.5.0' });
    const res = await record();
    assert.ok(verifySignature(publicKey, res.headers.get('x-versimo-signature'), await res.text()));
  });
});

describe('Cloudflare purge hook', () => {
  it('posts the URLs to the zone purge endpoint with the token and never logs it', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const purge = purgeVia({ zoneId: 'zone1', token: 'tok-abc' }, (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Response.json({ success: true });
    }) as unknown as typeof fetch);
    await purge(['https://versimo.dev/_edge/records/p/m.json']);
    assert.equal(calls[0]!.url, 'https://api.cloudflare.com/client/v4/zones/zone1/purge_cache');
    assert.deepEqual(JSON.parse(calls[0]!.init.body as string), { files: ['https://versimo.dev/_edge/records/p/m.json'] });
    assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, 'Bearer tok-abc');
  });

  it('throws without the token in the message when Cloudflare refuses', async () => {
    const purge = purgeVia({ zoneId: 'z', token: 'tok-secret' }, (async () => new Response('no', { status: 403 })) as unknown as typeof fetch);
    await assert.rejects(purge(['https://versimo.dev/x']), (e: Error) => /403/.test(e.message) && !e.message.includes('tok-secret'));
  });

  it('does nothing for an empty list', async () => {
    let called = false;
    await purgeVia({ zoneId: 'z', token: 't' }, (async () => ((called = true), new Response('{}'))) as unknown as typeof fetch)([]);
    assert.equal(called, false);
  });
});

describe('worker wiring', () => {
  it('is off without the Workers cache, signs with the update key, and purges globally only with zone and token', async () => {
    const { recordsEdge } = await import('../src/worker.js');
    const g = globalThis as { caches?: unknown };
    const before = g.caches;
    try {
      g.caches = undefined;
      assert.equal(recordsEdge({}), undefined);
      g.caches = { default: new Edge() };
      const plain = recordsEdge({ UPDATES_SIGNING_KEY: 'pem' })!;
      assert.equal(plain.signingKey, 'pem');
      assert.equal(plain.purge, undefined);
      assert.equal(typeof recordsEdge({ CF_ZONE_ID: 'z', CF_PURGE_TOKEN: 't' })!.purge, 'function');
      assert.equal(recordsEdge({ CF_ZONE_ID: 'z' })!.purge, undefined);
    } finally {
      g.caches = before;
    }
  });
});
