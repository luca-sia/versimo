import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createApp, type Config } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';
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

function call(app: ReturnType<typeof createApp>, session: string | null, method: string, path: string, body?: unknown) {
  return app(
    new Request(ORIGIN + path, {
      method,
      headers: {
        ...(session ? { cookie: session } : {}),
        origin: ORIGIN,
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

async function setup() {
  const store = new MemoryStore();
  const app = createApp({ store, config, fetch: fakeIdp().fetch });
  const session = await signIn(app);
  const { project } = (await (await call(app, session, 'POST', '/api/projects', { name: 'Shop' })).json()) as {
    project: { id: string };
  };
  const base = `/api/projects/${project.id}/modules`;
  const created = await call(app, session, 'POST', base, { module: 'checkout', current: '2.0.0', last: '1.0.0' });
  assert.equal(created.status, 201);
  await call(app, session, 'POST', `${base}/checkout/draft`, { version: '2.1.0' });
  await call(app, session, 'POST', `${base}/checkout/rollout`, { rollout: 25 });
  const { readKey } = (await (await call(app, session, 'POST', `/api/projects/${project.id}/read-key`)).json()) as {
    readKey: string;
  };
  const { deployKey } = (await (await call(app, session, 'POST', `/api/projects/${project.id}/deploy-key`)).json()) as {
    deployKey: string;
  };
  return { app, store, session, project, base, readKey, deployKey };
}

describe('never stale modules', () => {
  it('lets an admin mark a module never stale and says why on the module detail', async () => {
    const { app, session, project, base } = await setup();
    const before = (await (await call(app, session, 'GET', `${base}/checkout`)).json()) as {
      module: { updatedAt: string; last: string; current: string; next: string; rollout: number };
    };
    const res = await call(app, session, 'POST', `${base}/checkout/never-stale`, {
      neverStale: true,
      reason: 'Kill switch for payments',
    });
    assert.equal(res.status, 200);
    const marked = ((await res.json()) as { module: Record<string, unknown> }).module;
    assert.equal(marked.neverStale, true);
    assert.equal(marked.neverStaleReason, 'Kill switch for payments');
    assert.equal(marked.last, '1.0.0');
    assert.equal(marked.current, '2.0.0');
    assert.equal(marked.next, '2.1.0');
    assert.equal(marked.rollout, 25);
    assert.equal(marked.updatedAt, before.module.updatedAt);

    const projectAnswer = (await (await call(app, session, 'GET', `/api/projects/${project.id}`)).json()) as {
      modules: Record<string, unknown>[];
    };
    assert.equal(projectAnswer.modules[0]!.neverStale, true);
    assert.equal(projectAnswer.modules[0]!.neverStaleReason, 'Kill switch for payments');

    const detail = (await (await call(app, session, 'GET', `${base}/checkout`)).json()) as {
      module: Record<string, unknown>;
    };
    assert.equal(detail.module.neverStale, true);
    assert.equal(detail.module.neverStaleReason, 'Kill switch for payments');
    assert.equal(detail.module.updatedAt, before.module.updatedAt);
  });

  it('uses a plain default reason when none is given and clears the reason when unmarked', async () => {
    const { app, session, base } = await setup();
    const marked = (await (
      await call(app, session, 'POST', `${base}/checkout/never-stale`, { neverStale: true })
    ).json()) as { module: Record<string, unknown> };
    assert.equal(marked.module.neverStale, true);
    assert.equal(marked.module.neverStaleReason, 'Marked never stale');

    const cleared = (await (
      await call(app, session, 'POST', `${base}/checkout/never-stale`, { neverStale: false })
    ).json()) as { module: Record<string, unknown> };
    assert.equal(cleared.module.neverStale, false);
    assert.equal(cleared.module.neverStaleReason, null);
    const detail = (await (await call(app, session, 'GET', `${base}/checkout`)).json()) as {
      module: Record<string, unknown>;
    };
    assert.equal(detail.module.neverStale, false);
    assert.equal(detail.module.neverStaleReason, null);
  });

  it('refuses a missing or non-boolean flag, a long or non-text reason, an unknown module and no session', async () => {
    const { app, session, base } = await setup();
    for (const body of [{}, { neverStale: 'yes' }, { neverStale: 1 }]) {
      assert.equal((await call(app, session, 'POST', `${base}/checkout/never-stale`, body)).status, 400);
    }
    for (const body of [
      { neverStale: true, reason: 5 },
      { neverStale: true, reason: 'x'.repeat(201) },
      { neverStale: false, reason: 5 },
    ]) {
      assert.equal((await call(app, session, 'POST', `${base}/checkout/never-stale`, body)).status, 400);
    }
    assert.equal((await call(app, session, 'POST', `${base}/missing/never-stale`, { neverStale: true })).status, 404);
    assert.equal((await call(app, null, 'POST', `${base}/checkout/never-stale`, { neverStale: true })).status, 401);
  });

  it('keeps the exemption and its reason through later release changes', async () => {
    const { app, session, base } = await setup();
    await call(app, session, 'POST', `${base}/checkout/never-stale`, { neverStale: true, reason: 'Kill switch' });
    const promoted = await call(app, session, 'POST', `${base}/checkout/promote`, {});
    assert.equal(promoted.status, 200);
    const detail = (await (await call(app, session, 'GET', `${base}/checkout`)).json()) as {
      module: Record<string, unknown>;
    };
    assert.equal(detail.module.neverStale, true);
    assert.equal(detail.module.neverStaleReason, 'Kill switch');
    assert.equal(detail.module.last, '2.0.0');
    assert.equal(detail.module.current, '2.1.0');
    assert.equal(detail.module.next, null);
  });

  it('leaves the public record, runtime file and update date unchanged so nothing is redeployed', async () => {
    const { app, session, base, readKey, deployKey } = await setup();
    const recordPath = `/api/records/${readKey}/checkout.json`;
    const beforeRecord = (await (await call(app, null, 'GET', recordPath)).json()) as Record<string, unknown>;
    assert.equal(beforeRecord.last, '1.0.0');
    assert.equal(beforeRecord.current, '2.0.0');
    assert.equal(beforeRecord.next, '2.1.0');

    const marked = await call(app, session, 'POST', `${base}/checkout/never-stale`, {
      neverStale: true,
      reason: 'Long lived',
    });
    assert.equal(marked.status, 200);

    const afterRecord = (await (await call(app, null, 'GET', recordPath)).json()) as Record<string, unknown>;
    assert.deepEqual(afterRecord, beforeRecord);
    assert.equal('neverStale' in afterRecord, false);
    assert.equal('neverStaleReason' in afterRecord, false);
    assert.equal(afterRecord.last, '1.0.0');
    assert.equal(afterRecord.current, '2.0.0');
    assert.equal(afterRecord.next, '2.1.0');

    const runtime = (await (await call(app, null, 'GET', `/api/runtime/${readKey}.json`)).json()) as {
      modules: Record<string, unknown>[];
    };
    const runtimeModule = runtime.modules.find((m) => m.module === 'checkout')!;
    assert.deepEqual(
      [runtimeModule.last, runtimeModule.current, runtimeModule.next, runtimeModule.updatedAt],
      [beforeRecord.last, beforeRecord.current, beforeRecord.next, beforeRecord.updatedAt],
    );
    assert.equal('neverStale' in runtimeModule, false);

    const ciModules = (await (
      await app(new Request(`${ORIGIN}/api/deploy/modules`, { headers: { authorization: `Bearer ${deployKey}` } }))
    ).json()) as { modules: Record<string, unknown>[] };
    const ciModule = ciModules.modules.find((m) => m.module === 'checkout')!;
    assert.equal(ciModule.neverStale, true);
    assert.equal(ciModule.neverStaleReason, 'Long lived');
    assert.deepEqual([ciModule.last, ciModule.current, ciModule.next], ['1.0.0', '2.0.0', '2.1.0']);
  });
});
