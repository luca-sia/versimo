import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createApp, type Config } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';
import { seedModule } from './lifecycle.js';
import { fakeIdp, goodCode, ISSUER } from './idp.js';

const config: Config = {
  issuer: ISSUER,
  clientId: 'versimo',
  clientSecret: 'client secret:+/',
  sessionSecret: 'a-session-secret-that-is-long-enough-1234',
  appOrigin: 'https://versimo.test',
};

const ORIGIN = config.appOrigin;

function cookiesOf(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const i = pair!.indexOf('=');
    out[pair!.slice(0, i)] = pair!.slice(i + 1);
  }
  return out;
}

async function signIn(app: ReturnType<typeof createApp>) {
  const start = await app(new Request(`${ORIGIN}/api/auth/login?return=%2Fapp`));
  const target = new URL(start.headers.get('location')!);
  const state = target.searchParams.get('state')!;
  const signInCookie = cookiesOf(start).versimo_signin!;
  const res = await app(
    new Request(`${ORIGIN}/app/callback?code=${goodCode(target)}&state=${state}`, {
      headers: { cookie: `versimo_signin=${signInCookie}` },
    }),
  );
  return `versimo_session=${cookiesOf(res).versimo_session}`;
}

function call(app: ReturnType<typeof createApp>, session: string, method: string, path: string, body?: unknown) {
  return app(
    new Request(ORIGIN + path, {
      method,
      headers: { cookie: session, origin: ORIGIN, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

describe('stale records route', () => {
  const setup = async () => {
    const store = new MemoryStore();
    const app = createApp({ store, config, fetch: fakeIdp().fetch });
    const session = await signIn(app);
    const { project } = (await (await call(app, session, 'POST', '/api/projects', { name: 'Shop' })).json()) as {
      project: { id: string };
    };
    const { deployKey } = (await (await call(app, session, 'POST', `/api/projects/${project.id}/deploy-key`)).json()) as {
      deployKey: string;
    };
    const { readKey } = (await (await call(app, session, 'POST', `/api/projects/${project.id}/read-key`)).json()) as {
      readKey: string;
    };
    const day = 86_400_000;
    // One reading of the clock, so dates the same number of days back are equal.
    const now = Date.now();
    const ago = (n: number) => new Date(now - n * day).toISOString();
    const lastAt = ago(45);
    const currentAt = ago(45);
    const nextAt = ago(5);
    const freshAt = ago(10);
    await seedModule(store, project.id, 'billing', { current: '1.0.0', at: ago(60) }, [
      { do: 'draft', version: '1.1.0', at: ago(50) },
      { do: 'promote', at: currentAt },
      { do: 'draft', version: '1.2.0', at: nextAt },
    ]);
    await seedModule(store, project.id, 'fresh', { current: '2.0.0', at: freshAt });
    const ci = (path: string, key = deployKey) =>
      app(new Request(ORIGIN + path, { headers: key ? { authorization: `Bearer ${key}` } : {} }));
    return { app, store, session, project, deployKey, readKey, ci, lastAt, currentAt, nextAt, freshAt };
  };

  it('needs a deploy key', async () => {
    const { ci, readKey } = await setup();
    assert.equal((await ci('/api/deploy/stale', '')).status, 401);
    assert.equal((await ci('/api/deploy/stale', 'vdk_wrong')).status, 401);
    assert.equal((await ci('/api/deploy/stale', readKey)).status, 401);
    assert.equal((await ci('/api/deploy/stale')).status, 200);
  });

  it('takes days from 1 to 365, default 30, and answers 400 for anything else', async () => {
    const { ci } = await setup();
    const fallback = await ci('/api/deploy/stale');
    assert.equal(fallback.status, 200);
    for (const bad of ['0', '366', '-1', '1.5', '30.5', 'abc', '', '30days', ' 30']) {
      assert.equal((await ci(`/api/deploy/stale?days=${encodeURIComponent(bad)}`)).status, 400, bad);
    }
    assert.equal((await ci('/api/deploy/stale?days=1')).status, 200);
    assert.equal((await ci('/api/deploy/stale?days=365')).status, 200);
    assert.deepEqual(await (await ci('/api/deploy/stale?days=30')).json(), await fallback.json());
  });

  it('lists the stale slots of each module with the date of the last history entry', async () => {
    const { ci, lastAt, currentAt, nextAt, freshAt } = await setup();
    assert.deepEqual(await (await ci('/api/deploy/stale')).json(), {
      stale: [
        { module: 'billing', slot: 'last', version: '1.0.0', at: lastAt },
        { module: 'billing', slot: 'current', version: '1.1.0', at: currentAt },
      ],
    });
    assert.deepEqual(await (await ci('/api/deploy/stale?days=1')).json(), {
      stale: [
        { module: 'billing', slot: 'last', version: '1.0.0', at: lastAt },
        { module: 'billing', slot: 'current', version: '1.1.0', at: currentAt },
        { module: 'billing', slot: 'next', version: '1.2.0', at: nextAt },
        { module: 'fresh', slot: 'current', version: '2.0.0', at: freshAt },
      ],
    });
    assert.deepEqual(await (await ci('/api/deploy/stale?days=60')).json(), { stale: [] });
  });

  it('leaves a module marked never stale out of the report until unmarked', async () => {
    const { app, session, project, ci, lastAt, currentAt, freshAt } = await setup();
    const base = `/api/projects/${project.id}/modules`;
    const marked = await call(app, session, 'POST', `${base}/billing/never-stale`, {
      neverStale: true,
      reason: 'Kill switch',
    });
    assert.equal(marked.status, 200);
    assert.deepEqual(await (await ci('/api/deploy/stale')).json(), { stale: [] });
    assert.deepEqual(await (await ci('/api/deploy/stale?days=1')).json(), {
      stale: [{ module: 'fresh', slot: 'current', version: '2.0.0', at: freshAt }],
    });
    const cleared = await call(app, session, 'POST', `${base}/billing/never-stale`, { neverStale: false });
    assert.equal(cleared.status, 200);
    assert.deepEqual(await (await ci('/api/deploy/stale')).json(), {
      stale: [
        { module: 'billing', slot: 'last', version: '1.0.0', at: lastAt },
        { module: 'billing', slot: 'current', version: '1.1.0', at: currentAt },
      ],
    });
  });
})
