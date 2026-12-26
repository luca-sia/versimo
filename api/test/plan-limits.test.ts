import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createApp, type Config } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';
import { FREE_PLAN_LIMITS, planLimitsFrom, projectLimitSentence, type PlanLimitsOf } from '../src/plan-limits.js';
import { fakeIdp, goodCode, ISSUER } from './idp.js';

const config: Config = {
  issuer: ISSUER,
  clientId: 'versimo',
  clientSecret: 'client secret:+/',
  sessionSecret: 'a-session-secret-that-is-long-enough-1234',
  appOrigin: 'https://versimo.test',
};

function cookieOf(res: Response, name: string): string {
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const i = pair!.indexOf('=');
    if (pair!.slice(0, i) === name) return pair!.slice(i + 1);
  }
  throw new Error(`no ${name} cookie`);
}

async function start(planLimits?: PlanLimitsOf, store = new MemoryStore()) {
  const app = createApp({ store, config, fetch: fakeIdp().fetch, planLimits });
  const login = await app(new Request(`${config.appOrigin}/api/auth/login?return=/app`));
  const target = new URL(login.headers.get('location')!);
  const res = await app(
    new Request(`${config.appOrigin}/app/callback?code=${goodCode(target)}&state=${target.searchParams.get('state')}`, {
      headers: { cookie: `versimo_signin=${cookieOf(login, 'versimo_signin')}` },
    }),
  );
  const session = `versimo_session=${cookieOf(res, 'versimo_session')}`;
  const add = (name: string) =>
    app(
      new Request(`${config.appOrigin}/api/projects`, {
        method: 'POST',
        headers: { cookie: session, origin: config.appOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      }),
    );
  const list = () => app(new Request(`${config.appOrigin}/api/projects`, { headers: { cookie: session } }));
  return { add, list };
}

describe('plan limits', () => {
  it('is off unless PLAN_LIMITS is exactly on', async () => {
    assert.equal(planLimitsFrom({}), undefined);
    assert.equal(planLimitsFrom({ PLAN_LIMITS: 'true' }), undefined);
    assert.deepEqual(await planLimitsFrom({ PLAN_LIMITS: 'on' })!('anyone'), FREE_PLAN_LIMITS);
  });

  it('holds the free plan to one project and 100 credits a month', () => {
    assert.deepEqual(FREE_PLAN_LIMITS, { projects: 1, aiCreditsPerMonth: 100 });
  });

  it('words the project limit in plain English', () => {
    assert.match(projectLimitSentence(1), /allows one project/);
    assert.match(projectLimitSentence(3), /allows 3 projects/);
  });

  it('refuses a second project on the free plan', async () => {
    const { add } = await start(planLimitsFrom({ PLAN_LIMITS: 'on' }));
    assert.equal((await add('Shop')).status, 201);
    const second = await add('Blog');
    assert.equal(second.status, 403);
    assert.match(JSON.stringify(await second.json()), /allows one project/);
  });

  it('holds parallel project creates to the plan limit', async () => {
    const store = new MemoryStore();
    const listProjects = store.listProjects.bind(store);
    store.listProjects = async (ownerId: string) => {
      const rows = await listProjects(ownerId);
      await new Promise((r) => setTimeout(r, 20));
      return rows;
    };
    const { add, list } = await start(planLimitsFrom({ PLAN_LIMITS: 'on' }), store);
    const replies = await Promise.all([add('One'), add('Two')]);
    assert.deepEqual(
      replies.map((r) => r.status).sort((a, b) => a - b),
      [201, 403],
    );
    const refused = replies.find((r) => r.status === 403)!;
    assert.deepEqual(await refused.json(), { error: projectLimitSentence(1) });
    const projects = (await (await list()).json()) as { projects: unknown[] };
    assert.equal(projects.projects.length, 1);
  });

  it('allows as many projects as the plan says', async () => {
    const { add } = await start(async () => ({ projects: 2, aiCreditsPerMonth: 100 }));
    assert.equal((await add('One')).status, 201);
    assert.equal((await add('Two')).status, 201);
    assert.equal((await add('Three')).status, 403);
  });

  it('sets no project limit when plan limits are off', async () => {
    const { add } = await start();
    assert.equal((await add('One')).status, 201);
    assert.equal((await add('Two')).status, 201);
  });
});
