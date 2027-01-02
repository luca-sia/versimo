import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createApp, type Config } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';
import { seal, unseal, type Kms } from '../src/seal.js';
import { sign } from '../src/session.js';
import { checkSetup, type SetupState } from '../src/setup-check.js';

const ORIGIN = 'https://versimo.test';
const SECRET = 'a-session-secret-that-is-long-enough-1234';
const AI_KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxQRST';
const PH_KEY = 'phx_abcdefghijklmnopHIJK';
const HOOK = 'https://hooks.slack.com/services/T000/B000/abcdefghijWXYZ';

const config: Config = {
  issuer: 'https://accounts.example/api/auth',
  clientId: 'versimo',
  clientSecret: 'client-secret',
  sessionSecret: SECRET,
  appOrigin: ORIGIN,
  setupCheck: true,
};

const freeCredits: Config['aiCredits'] = {
  model: { units: () => 1, run: async () => { throw new Error('no model call'); } },
  dailyCap: 1000,
};

/** A project with everything in place, so each test changes one thing. */
const healthy: SetupState = {
  github: { repo: 'acme/shop' },
  ai: 'own-key',
  credits: undefined,
  posthogUnreadable: false,
  slackUnreadable: false,
  modules: [{ module: 'billing', healthy: true, last: '1.0.0' }],
  readKey: true,
};

const ids = (over: Partial<SetupState>) => checkSetup({ ...healthy, ...over }).map((f) => f.id);
const textOf = (over: Partial<SetupState>, id: string) => checkSetup({ ...healthy, ...over }).find((f) => f.id === id)!.text;

describe('checkSetup', () => {
  it('finds nothing in a fully set up project, on an own key or on free credits', () => {
    assert.deepEqual(checkSetup(healthy), []);
    assert.deepEqual(checkSetup({ ...healthy, ai: 'credits', credits: { left: 1 } }), []);
  });

  it('says when GitHub is connected with no repository picked', () => {
    assert.deepEqual(ids({ github: { repo: null } }), ['repository-not-chosen']);
    // One cause: no second finding about the missing repository.
    assert.deepEqual(ids({ github: { repo: null }, ai: 'off' }), ['repository-not-chosen']);
    assert.deepEqual(ids({ github: { repo: null }, ai: 'credits', credits: { left: 5 } }), ['repository-not-chosen']);
  });

  it('says when AI review is set up with no repository linked, once', () => {
    assert.deepEqual(ids({ github: null }), ['reviews-without-repository']);
    assert.deepEqual(ids({ github: null, ai: 'credits', credits: { left: 5 } }), ['reviews-without-repository']);
    assert.deepEqual(ids({ github: null, ai: 'own-key-unreadable' }), ['reviews-without-repository', 'ai-key-unreadable']);
  });

  it('asks to connect GitHub only when AI review is not set up', () => {
    assert.deepEqual(ids({ github: null, ai: 'off' }), ['github-not-connected']);
    // Free credits are not on, so the choice sets nothing up.
    assert.deepEqual(ids({ github: null, ai: 'credits' }), ['github-not-connected']);
  });

  it('says reviews are off for a linked repository with no AI choice that works', () => {
    assert.deepEqual(ids({ ai: 'off' }), ['reviews-off']);
    assert.deepEqual(ids({ ai: 'credits' }), ['reviews-off']);
    assert.deepEqual(ids({ ai: 'own-key-unreadable' }), ['ai-key-unreadable']);
  });

  it('names each saved value that cannot be opened, and says to wait first', () => {
    for (const [over, id] of [
      [{ ai: 'own-key-unreadable' }, 'ai-key-unreadable'],
      [{ posthogUnreadable: true }, 'posthog-key-unreadable'],
      [{ slackUnreadable: true }, 'slack-webhook-unreadable'],
    ] as const) {
      assert.deepEqual(ids(over), [id]);
      assert.match(textOf(over, id), /Try again in a few minutes.*add it again/);
    }
  });

  it('says when the free credits are used up', () => {
    assert.deepEqual(ids({ ai: 'credits', credits: { left: 0 } }), ['credits-used-up']);
    assert.match(textOf({ ai: 'credits', credits: { left: 0 } }, 'credits-used-up'), /1st \(UTC\).*Anthropic key/);
    assert.deepEqual(ids({ ai: 'own-key', credits: { left: 0 } }), []);
    assert.deepEqual(ids({ ai: 'off', credits: { left: 0 } }), ['reviews-off']);
  });

  it('names the card as the app does, with and without free credits', () => {
    assert.match(textOf({ ai: 'off' }, 'reviews-off'), /AI on your own key card/);
    assert.ok(!textOf({ ai: 'off' }, 'reviews-off').includes('free credits'));
    assert.match(textOf({ ai: 'off', credits: { left: 3 } }, 'reviews-off'), /Release checks card.*Use free credits/);
    assert.match(textOf({ ai: 'own-key-unreadable', credits: { left: 3 } }, 'ai-key-unreadable'), /Release checks card/);
  });

  it('calls the AI review a release check in what a customer reads', () => {
    const said = (over: Partial<SetupState>) => checkSetup({ ...healthy, ...over }).map((f) => `${f.title}. ${f.text}`).join(' ');
    assert.match(said({ github: null }), /^Release check has no repository\. A release check is set up.*no release check can run/);
    assert.match(said({ github: null, ai: 'off' }), /Release checks and patch drafts need a repository/);
    assert.match(said({ ai: 'off' }), /^Release check is off\. This project has no release check yet/);
    assert.match(said({ ai: 'off', credits: { left: 3 } }), /^Release check is off\. This project has no release check yet/);
    for (const over of [{ github: null }, { github: null, ai: 'off' }, { ai: 'off' }, { ai: 'off', credits: { left: 3 } }] as const) {
      assert.doesNotMatch(said(over), /AI review/i);
    }
  });

  it('lists the unhealthy modules, true with and without a last version', () => {
    const modules = [
      { module: 'billing', healthy: false, last: '1.0.0' },
      { module: 'cart', healthy: true, last: '1.0.0' },
      { module: 'search', healthy: false, last: null },
    ];
    const [found] = checkSetup({ ...healthy, modules });
    assert.equal(found!.id, 'module-unhealthy');
    assert.deepEqual(found!.modules, ['billing', 'search']);
    assert.match(found!.text, /last version/);
    assert.match(found!.text, /no last version.*current/);
  });

  it('asks for a first module, and for a read key only once there are modules', () => {
    assert.deepEqual(ids({ modules: [] }), ['no-modules']);
    assert.deepEqual(ids({ modules: [], readKey: false }), ['no-modules']);
    assert.deepEqual(ids({ readKey: false }), ['no-read-key']);
    assert.match(textOf({ readKey: false }, 'no-read-key'), /only need/);
  });

  it('gives every finding the fix its button runs', () => {
    const fixOf = (over: Partial<SetupState>, id: string) =>
      checkSetup({ ...healthy, ...over }).find((f) => f.id === id)!.fix;
    const open = (place: string, label: string) => ({ action: 'open', place, label });
    assert.deepEqual(fixOf({ github: { repo: null } }, 'repository-not-chosen'), open('github', 'Choose a repository'));
    assert.deepEqual(fixOf({ github: null }, 'reviews-without-repository'), open('github', 'Connect GitHub'));
    assert.deepEqual(fixOf({ github: null, ai: 'off' }, 'github-not-connected'), open('github', 'Connect GitHub'));
    assert.deepEqual(fixOf({ ai: 'own-key-unreadable' }, 'ai-key-unreadable'), open('ai', 'Check your Anthropic key'));
    assert.deepEqual(fixOf({ posthogUnreadable: true }, 'posthog-key-unreadable'), open('posthog', 'Check your PostHog key'));
    assert.deepEqual(fixOf({ slackUnreadable: true }, 'slack-webhook-unreadable'), open('slack', 'Check your Slack webhook'));
    assert.deepEqual(fixOf({ ai: 'credits', credits: { left: 0 } }, 'credits-used-up'), open('ai', 'Add your own key'));
    assert.deepEqual(fixOf({ modules: [] }, 'no-modules'), open('modules', 'Add a module'));
    assert.deepEqual(fixOf({ readKey: false }, 'no-read-key'), open('keys', 'Create a read key'));
  });

  it('offers free credits only while some are left', () => {
    const fix = (credits: SetupState['credits']) =>
      checkSetup({ ...healthy, ai: 'off', credits }).find((f) => f.id === 'reviews-off')!.fix;
    assert.deepEqual(fix({ left: 1 }), { action: 'use-credits', label: 'Use free credits' });
    for (const none of [{ left: 0 }, undefined]) {
      assert.deepEqual(fix(none), { action: 'open', place: 'ai', label: 'Add your own key' });
    }
  });

  it('offers a roll back only for unhealthy modules with a last version', () => {
    const fix = (modules: SetupState['modules']) =>
      checkSetup({ ...healthy, modules }).find((f) => f.id === 'module-unhealthy')!.fix;
    const billing = { module: 'billing', healthy: false, last: '1.0.0' };
    const search = { module: 'search', healthy: false, last: null };
    const fine = { module: 'sign-in', healthy: true, last: '1.0.0' };
    assert.deepEqual(fix([billing, search, fine]), { action: 'rollback', modules: ['billing'], label: 'Roll back' });
    assert.deepEqual(fix([search, fine]), { action: 'open', place: 'modules', label: 'Open Modules' });
  });

  it('puts problems before setup steps, each in a fixed order', () => {
    const all = checkSetup({
      github: { repo: null },
      ai: 'own-key-unreadable',
      credits: undefined,
      posthogUnreadable: true,
      slackUnreadable: true,
      modules: [{ module: 'billing', healthy: false, last: '1.0.0' }],
      readKey: false,
    });
    assert.deepEqual(all.map((f) => [f.level, f.id]), [
      ['problem', 'repository-not-chosen'],
      ['problem', 'ai-key-unreadable'],
      ['problem', 'posthog-key-unreadable'],
      ['problem', 'slack-webhook-unreadable'],
      ['problem', 'module-unhealthy'],
      ['setup', 'no-read-key'],
    ]);
    assert.deepEqual(ids({ github: null, ai: 'credits', credits: { left: 0 } }), ['reviews-without-repository', 'credits-used-up']);
    assert.deepEqual(ids({ github: null, ai: 'off', modules: [] }), ['no-modules', 'github-not-connected']);
    assert.deepEqual(ids({ ai: 'off', readKey: false }), ['reviews-off', 'no-read-key']);
  });

  it('writes plain sentences with no dashes or semicolons', () => {
    const states: Partial<SetupState>[] = [
      { github: { repo: null } },
      { github: null },
      { github: null, ai: 'off', modules: [] },
      { ai: 'off' },
      { ai: 'off', credits: { left: 3 } },
      { ai: 'own-key-unreadable', posthogUnreadable: true, slackUnreadable: true, readKey: false },
      { ai: 'credits', credits: { left: 0 }, modules: [{ module: 'billing', healthy: false, last: '1.0.0' }] },
    ];
    for (const f of states.flatMap((s) => checkSetup({ ...healthy, ...s }))) {
      assert.doesNotMatch(`${f.title} ${f.text}`, /[;\u2013\u2014]| - |KMS|Worker|store|seal/i, f.id);
    }
  });
});

const fakeKms = (): Kms => ({
  dataKey: async () => ({ key: new Uint8Array(32).fill(7), wrapped: 'wrapped' }),
  unwrap: async () => new Uint8Array(32).fill(7),
});

async function setup(over: Partial<Config> = {}) {
  const outbound: string[] = [];
  const offline = (async (input: string | URL | Request) => {
    outbound.push(String(input));
    throw new Error('no outbound calls');
  }) as typeof fetch;
  const store = new MemoryStore();
  const user = await store.upsertUser({ issuer: config.issuer, subject: 'cat', email: 'cat@example.test', name: 'Catrin' });
  const project = await store.createProject(user.id, 'Shop');
  const cookieOf = async (uid: string) => `versimo_session=${await sign({ uid, name: null, email: null }, SECRET, 3600)}`;
  const cookie = await cookieOf(user.id);
  const app = createApp({ store, config: { ...config, ...over }, fetch: offline });
  const call = (method = 'GET', { id = project.id, as = cookie, tail = '' } = {}) =>
    app(
      new Request(`${ORIGIN}/api/projects/${id}/setup-check${tail}`, {
        method,
        headers: { cookie: as, origin: ORIGIN },
      }),
    );
  const findings = async () => {
    const res = await call();
    assert.equal(res.status, 200);
    return (await res.json()) as { findings: { id: string; modules?: string[] }[]; checkedAt: string };
  };
  const found = async () => (await findings()).findings.map((f) => f.id);
  const addModule = (healthy = true) =>
    store.createModule(
      project.id,
      {
        module: 'billing',
        last: null,
        current: '2.3.0',
        next: null,
        rollout: 0,
        healthy,
        updatedAt: new Date().toISOString(),
        neverStale: false,
        neverStaleReason: null,
      },
      { module: 'billing', at: new Date().toISOString(), action: 'create', from: null, to: '2.3.0', by: 'Catrin' },
      { kind: 'app', userId: user.id, client: null },
    );
  /** Everything in place, each secret sealed for its own purpose. */
  const fill = async (kms?: Kms) => {
    await addModule();
    await store.setGithub(user.id, project.id, { installationId: 1, repo: 'acme/shop' });
    await store.setAi(user.id, project.id, { quality: 'balanced', sealedKey: await seal(AI_KEY, SECRET, 'anthropic-key', kms) });
    await store.setPosthog(user.id, project.id, { region: 'eu', projectId: 5, sealedKey: await seal(PH_KEY, SECRET, 'posthog-key', kms) });
    await store.setSlack(user.id, project.id, await seal(HOOK, SECRET, 'slack-webhook', kms));
    await store.setKey(user.id, project.id, 'read', 'a'.repeat(64));
  };
  return { store, user, project, call, cookieOf, findings, found, addModule, fill, outbound };
}

const clean = (body: string) => {
  for (const secret of [AI_KEY, 'QRST', PH_KEY, 'HIJK', HOOK, 'WXYZ', 'hooks.slack.com', 'v1.', 'v2.', 'cat@example.test', 'Catrin']) {
    assert.ok(!body.includes(secret), secret);
  }
};

describe('GET /api/projects/:id/setup-check', () => {
  it('gives an empty list for a fully set up project, with no outbound call', async (t) => {
    const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('no outbound calls'); });
    for (const kms of [undefined, fakeKms()]) {
      const ctx = await setup({ kms });
      await ctx.fill(kms);
      const answer = await ctx.findings();
      assert.deepEqual(answer.findings, []);
      assert.equal(new Date(answer.checkedAt).toISOString(), answer.checkedAt);
      assert.deepEqual(ctx.outbound, []);
    }
    assert.equal(outbound.mock.callCount(), 0);
  });

  it('reports a new project as steps to take', async () => {
    const ctx = await setup();
    assert.deepEqual(await ctx.found(), ['no-modules', 'github-not-connected']);
  });

  it('reports saved values it cannot open, and never a secret or a hint', async () => {
    const down: Kms = { ...fakeKms(), unwrap: async () => { throw new Error('KMS answered 503'); } };
    const ctx = await setup({ kms: down });
    await ctx.fill(fakeKms());
    const body = await (await ctx.call()).text();
    assert.deepEqual(
      JSON.parse(body).findings.map((f: { id: string }) => f.id),
      ['ai-key-unreadable', 'posthog-key-unreadable', 'slack-webhook-unreadable'],
    );
    clean(body);
    assert.deepEqual(ctx.outbound, []);
  });

  it('opens each value only with its own purpose', async () => {
    const ctx = await setup();
    await ctx.fill();
    const wrong = await seal(AI_KEY, SECRET, 'posthog-key');
    assert.equal(await unseal(wrong, SECRET, 'anthropic-key'), null);
    await ctx.store.setAi(ctx.user.id, ctx.project.id, { quality: 'fast', sealedKey: wrong });
    assert.deepEqual(await ctx.found(), ['ai-key-unreadable']);
  });

  it('counts the free credits of this month from the plan limits', async () => {
    const ctx = await setup({ aiCredits: freeCredits });
    await ctx.fill();
    await ctx.store.setAi(ctx.user.id, ctx.project.id, { quality: 'fast', sealedKey: null });
    assert.deepEqual(await ctx.found(), []);
    const now = new Date().toISOString();
    for (let i = 0; i < 100; i += 1) {
      assert.ok(await ctx.store.takeAiCredit(ctx.user.id, `${now.slice(0, 7)}-01`, 100, now.slice(0, 10), 0, 1000));
    }
    assert.deepEqual(await ctx.found(), ['credits-used-up']);
  });

  it('names the unhealthy modules and leaks nothing', async () => {
    const ctx = await setup();
    await ctx.addModule(false);
    await ctx.fill();
    const body = await (await ctx.call()).text();
    assert.deepEqual(JSON.parse(body).findings[0].modules, ['billing']);
    clean(body);
  });

  it('is not there while the switch is off', async () => {
    for (const setupCheck of [false, undefined]) {
      const ctx = await setup({ setupCheck });
      assert.equal((await ctx.call()).status, 404);
      assert.equal((await ctx.call('POST')).status, 404);
    }
  });

  it('takes only GET', async () => {
    const ctx = await setup();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal((await ctx.call(method)).status, 405, method);
    assert.equal((await ctx.call('GET', { tail: '/more' })).status, 404);
  });

  it('needs a session, and the project of the signed in person', async () => {
    const ctx = await setup();
    assert.equal((await ctx.call('GET', { as: '' })).status, 401);
    const other = await ctx.store.upsertUser({ issuer: config.issuer, subject: 'dog', email: null, name: 'Dog' });
    const res = await ctx.call('GET', { as: await ctx.cookieOf(other.id) });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'No such project' });
    assert.equal((await ctx.call('GET', { id: 'not-a-project' })).status, 404);
  });

  it('answers 500, never a partial report, when the store fails', async (t) => {
    t.mock.method(console, 'error', () => {});
    for (const method of ['getGithub', 'getAi', 'getPosthog', 'getSlack', 'listModules', 'hasKey', 'listAiCredits'] as const) {
      const ctx = await setup({ aiCredits: freeCredits });
      await ctx.fill();
      ctx.store[method] = async () => { throw new Error('database down'); };
      const res = await ctx.call();
      assert.equal(res.status, 500, method);
      assert.deepEqual(await res.json(), { error: 'Something went wrong' });
    }
  });
});
