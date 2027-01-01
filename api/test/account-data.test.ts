import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { RegistryRecord } from '../../src/index.js';
import { createApp, type Config } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';
import { createOidc } from '../src/oidc.js';
import { SUPPORT_TICKET_LIMITS } from '../src/support-tickets.js';
import { ACCOUNT_DATA_EVENT, fakeIdp, goodCode, ISSUER, LOGOUT_EVENT, newKey, type FakeIdp, type Tamper } from './idp.js';
import { DEPLOY_KEY, MemoryBucket, READ_KEY } from './updates-helpers.js';

const config: Config = {
  issuer: ISSUER,
  clientId: 'versimo',
  clientSecret: 'client secret',
  sessionSecret: 'a-session-secret-that-is-long-enough-1234',
  appOrigin: 'https://versimo.test',
};
const ADDRESS = `${config.appOrigin}/api/auth/account-data`;
const FORM = 'application/x-www-form-urlencoded';

type Answer = { status: string; data?: Record<string, any> };

function setUp(sub = 'test-user') {
  const idp = fakeIdp(sub, 'Test User');
  const store = new MemoryStore();
  const app = createApp({ store, config, fetch: idp.fetch });
  return { idp, store, app };
}

const post = (app: ReturnType<typeof createApp>, token: string | string[], headers: Record<string, string> = {}) => {
  const body = new URLSearchParams();
  for (const t of [token].flat()) body.append('account_data_token', t);
  return app(new Request(ADDRESS, { method: 'POST', headers: { 'content-type': FORM, ...headers }, body: body.toString() }));
};

function cookiesOf(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of res.headers.getSetCookie()) {
    const pair = line.split(';')[0]!;
    const i = pair.indexOf('=');
    out[pair.slice(0, i)] = pair.slice(i + 1);
  }
  return out;
}

async function signIn(app: ReturnType<typeof createApp>) {
  const start = await app(new Request(`${config.appOrigin}/api/auth/login`));
  const target = new URL(start.headers.get('location')!);
  const res = await app(
    new Request(`${config.appOrigin}/app/callback?code=${goodCode(target)}&state=${target.searchParams.get('state')}`, {
      headers: { cookie: `versimo_signin=${cookiesOf(start).versimo_signin}` },
    }),
  );
  return `versimo_session=${cookiesOf(res).versimo_session}`;
}

/** A person with one project, one module and its history, as sign-in and the app would leave them. */
async function person(store: MemoryStore, subject: string, name: string) {
  const user = await store.upsertUser({ issuer: ISSUER, subject, email: `${subject}@example.com`, name });
  const project = await store.createProject(user.id, `${name} project`);
  const entry = { module: 'checkout', at: new Date().toISOString(), action: 'create' as const, from: null, to: '1.0.0', by: name };
  await store.createModule(
    project.id,
    {
      module: 'checkout',
      last: null,
      current: '1.0.0',
      next: null,
      rollout: 0,
      healthy: true,
      updatedAt: entry.at,
      neverStale: false,
      neverStaleReason: null,
    },
    entry,
    { kind: 'app', userId: user.id, client: null },
  );
  return { user, project };
}

describe('account data token checks', () => {
  const check = async (make: (idp: FakeIdp) => Promise<string>, tamper: Tamper = {}) => {
    const idp = fakeIdp('test-user', 'Test User', tamper);
    return createOidc(ISSUER, idp.fetch).accountDataToken(await make(idp), { clientId: 'versimo' });
  };

  it('gives the person, the action and the token id of a good token', async () => {
    for (const action of ['export', 'check', 'erase']) {
      const got = await check((idp) => idp.accountDataToken(action, { claims: { jti: 'jti-1' } }));
      assert.deepEqual(got, { subject: 'test-user', action, jti: 'jti-1' });
    }
  });

  const now = () => Math.floor(Date.now() / 1000);
  const bad: [string, () => Promise<{ claims?: Record<string, unknown>; header?: Record<string, unknown>; signWith?: CryptoKey }>][] = [
    ['another issuer', async () => ({ claims: { iss: 'https://evil.example' } })],
    ['another audience', async () => ({ claims: { aud: 'someone-else' } })],
    ['two audiences', async () => ({ claims: { aud: ['versimo', 'someone-else'] } })],
    ['a signature by another key', async () => ({ signWith: (await newKey()).privateKey })],
    ['no algorithm', async () => ({ header: { alg: 'none' } })],
    ['a critical header', async () => ({ header: { crit: ['x'] } })],
    ['the ID token type', async () => ({ header: { typ: 'JWT' } })],
    ['the logout token type', async () => ({ header: { typ: 'logout+jwt' } })],
    ['no type', async () => ({ header: { typ: undefined } })],
    ['no events claim', async () => ({ claims: { events: undefined } })],
    ['the logout event', async () => ({ claims: { events: { [LOGOUT_EVENT]: {} } } })],
    ['an event that is not an object', async () => ({ claims: { events: { [ACCOUNT_DATA_EVENT]: true } } })],
    ['an event that is a list', async () => ({ claims: { events: { [ACCOUNT_DATA_EVENT]: [] } } })],
    ['an unknown action', async () => ({ claims: { events: { [ACCOUNT_DATA_EVENT]: { action: 'wipe' } } } })],
    ['no action', async () => ({ claims: { events: { [ACCOUNT_DATA_EVENT]: {} } } })],
    ['no person', async () => ({ claims: { sub: undefined } })],
    ['an empty person', async () => ({ claims: { sub: '' } })],
    ['a person that is too long', async () => ({ claims: { sub: 'x'.repeat(256) } })],
    ['no token id', async () => ({ claims: { jti: undefined } })],
    ['a token id that is too long', async () => ({ claims: { jti: 'x'.repeat(256) } })],
    ['an expired token', async () => ({ claims: { iat: now() - 200, exp: now() - 100 } })],
    ['a token from the future', async () => ({ claims: { iat: now() + 600, exp: now() + 900 } })],
    ['a token issued too long ago', async () => ({ claims: { iat: now() - 3600, exp: now() + 3600 } })],
  ];
  for (const [name, tamper] of bad) {
    it(`refuses ${name}`, async () => {
      const t = await tamper();
      await assert.rejects(check((idp) => idp.accountDataToken('export', t)), /^Error: account-data-token-/);
    });
  }

  it('does not take a logout token', async () => {
    await assert.rejects(check((idp) => idp.logoutToken('sid-1')), /^Error: account-data-token-/);
  });
});

describe('the account-data address', () => {
  it('exports everything held for the person and nothing of anyone else', async () => {
    const { idp, store, app } = setUp();
    const mine = await person(store, 'test-user', 'Test User');
    const other = await person(store, 'someone-else', 'Someone Else');
    const plan = (name: string): RegistryRecord => ({ format: 1, registry: 'plan-free', updatedAt: '2026-12-10T09:00:00Z', routes: [], holders: [{ holder: name, module: name }] });
    await store.setPlanRecord(mine.project.id, 'free', plan('checkout'));
    await store.setPlanRecord(other.project.id, 'free', plan('not-yours'));
    await store.setAiInstructions(mine.user.id, mine.project.id, 'Check money maths first.');
    await store.setAiInstructions(other.user.id, other.project.id, 'Not yours.');
    const link = { installationId: 42, repo: 'acme/shop' };
    await store.setGithub(mine.user.id, mine.project.id, link);
    await store.addLesson(mine.user.id, mine.project.id, { kind: 'fact', text: 'The gateway checks sign-in.', path: null }, link, { id: 77, private: true }, 'Test User');
    await store.setGithub(other.user.id, other.project.id, link);
    await store.addLesson(other.user.id, other.project.id, { kind: 'fact', text: 'Not yours.', path: null }, link, { id: 77, private: true }, null);
    const res = await post(app, await idp.accountDataToken('export'));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const answer = (await res.json()) as Answer;
    assert.equal(answer.status, 'ok');
    const data = answer.data!;
    assert.equal(data.user.email, 'test-user@example.com');
    assert.equal(data.user.name, 'Test User');
    assert.equal(data.projects.length, 1);
    assert.equal(data.projects[0].id, mine.project.id);
    assert.equal(data.projects[0].modules[0].module, 'checkout');
    assert.equal(data.projects[0].history[0].action, 'create');
    assert.deepEqual(data.projects[0].planRecords, [{ plan: 'free', record: plan('checkout') }]);
    assert.deepEqual(data.projects[0].reviewMemory.lessons.map((l: { text: string }) => l.text), ['The gateway checks sign-in.']);
    assert.equal(data.projects[0].reviewMemory.settings.teach, 'off');
    assert.equal(data.projects[0].aiInstructions, 'Check money maths first.');
    const text = JSON.stringify(answer);
    assert.ok(!text.includes('Someone Else') && !text.includes('someone-else') && !text.includes('not-yours') && !text.includes('Not yours.'));
  });

  it('exports and erases the support tickets of the person, with the switch off', async () => {
    const { idp, store, app } = setUp();
    const mine = await person(store, 'test-user', 'Test User');
    const other = await person(store, 'someone-else', 'Someone Else');
    const now = new Date().toISOString();
    const ask = (message: string) => ({ topic: 'problem' as const, message, projectId: null, createdAt: now, dueAt: now });
    for (let i = 0; i < 51; i++) {
      const saved = await store.addSupportTicket(mine.user.id, ask(`Mine ${i}`), { open: 100, perDay: 100, keepDays: 180 });
      assert.ok(typeof saved === 'object');
    }
    await store.addSupportTicket(other.user.id, ask('Not yours.'), SUPPORT_TICKET_LIMITS);

    const answer = (await (await post(app, await idp.accountDataToken('export'))).json()) as Answer;
    assert.equal(answer.data!.supportTickets.length, 51);
    assert.equal(answer.data!.supportTickets[0].message, 'Mine 50');
    assert.ok(!JSON.stringify(answer).includes('Not yours.'));

    await post(app, await idp.accountDataToken('erase'));
    assert.deepEqual(await store.listSupportTickets(mine.user.id, 100), []);
    assert.equal((await store.listSupportTickets(other.user.id, 100)).length, 1);
  });

  it('leaves out every key and sealed secret', async () => {
    const { idp, store, app } = setUp();
    const { user, project } = await person(store, 'test-user', 'Test User');
    await store.setKey(user.id, project.id, 'read', 'hash-of-a-read-key');
    await store.setAi(user.id, project.id, { quality: 'best', sealedKey: 'sealed-anthropic-key' });
    await store.setPosthog(user.id, project.id, { region: 'eu', projectId: 7, sealedKey: 'sealed-posthog-key' });
    await store.setSlack(user.id, project.id, 'sealed-slack-webhook');
    await store.setGithub(user.id, project.id, { installationId: 5, repo: 'acme/shop' });
    const answer = (await (await post(app, await idp.accountDataToken('export'))).json()) as Answer;
    const text = JSON.stringify(answer);
    for (const secret of ['hash-of-a-read-key', 'sealed-anthropic-key', 'sealed-posthog-key', 'sealed-slack-webhook']) assert.ok(!text.includes(secret));
    const p = answer.data!.projects[0];
    assert.equal(p.github.repo, 'acme/shop');
    assert.equal(p.posthog.projectId, 7);
    assert.equal(p.slack, true);
    assert.equal(p.ai.quality, 'best');
    assert.equal(p.keys.read, true);
  });

  it('answers none when it holds nothing for the person', async () => {
    const { idp, app } = setUp();
    for (const action of ['export', 'check', 'erase']) {
      const res = await post(app, await idp.accountDataToken(action));
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: 'none' });
    }
  });

  it('checks without changing anything', async () => {
    const { idp, store, app } = setUp();
    const { user } = await person(store, 'test-user', 'Test User');
    const res = await post(app, await idp.accountDataToken('check'));
    assert.deepEqual(await res.json(), { status: 'clear' });
    assert.equal((await store.listProjects(user.id)).length, 1);
  });

  it('erases the person and their projects, and only theirs', async () => {
    const { idp, store, app } = setUp();
    const mine = await person(store, 'test-user', 'Test User');
    const other = await person(store, 'someone-else', 'Someone Else');
    const res = await post(app, await idp.accountDataToken('erase'));
    assert.deepEqual(await res.json(), { status: 'erased' });
    assert.deepEqual(await store.listProjects(mine.user.id), []);
    assert.equal(await store.getProject(mine.user.id, mine.project.id), null);
    assert.deepEqual(await store.listModules(mine.project.id), []);
    assert.equal((await store.listProjects(other.user.id)).length, 1);
    // Asking again, as accounts does to finish a half done delete, finds nothing.
    assert.deepEqual(await (await post(app, await idp.accountDataToken('erase'))).json(), { status: 'none' });
    assert.deepEqual(await (await post(app, await idp.accountDataToken('export'))).json(), { status: 'none' });
  });

  it('signs out the person once their account is erased and leaves other people signed in', async () => {
    const idp = fakeIdp('test-user', 'Test User');
    const otherIdp = fakeIdp('someone-else', 'Someone Else');
    const store = new MemoryStore();
    const app = createApp({ store, config, fetch: idp.fetch });
    const otherApp = createApp({ store, config, fetch: otherIdp.fetch });
    const session = await signIn(app);
    const otherSession = await signIn(otherApp);

    const me = async (a: ReturnType<typeof createApp>, cookie: string) =>
      ((await (await a(new Request(`${config.appOrigin}/api/me`, { headers: { cookie } }))).json()) as { user: unknown }).user;
    let activeChecks = 0;
    const checkActive = store.sessionActive.bind(store);
    store.sessionActive = async (userId, sid) => (activeChecks++, checkActive(userId, sid));
    assert.ok(await me(app, session));
    assert.equal(activeChecks, 1);

    assert.deepEqual(await (await post(app, await idp.accountDataToken('erase'))).json(), { status: 'erased' });

    assert.equal(await me(app, session), null);
    assert.equal((await app(new Request(`${config.appOrigin}/api/projects`, { headers: { cookie: session } }))).status, 401);
    const createRes = await app(
      new Request(`${config.appOrigin}/api/projects`, {
        method: 'POST',
        headers: { cookie: session, origin: config.appOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Ghost' }),
      }),
    );
    assert.equal(createRes.status, 401);
    assert.ok(await me(otherApp, otherSession));

    // Signing in again creates a new person id, so the old cookie stays signed out.
    const freshSession = await signIn(app);
    assert.equal(await me(app, session), null);
    assert.ok(await me(app, freshSession));
  });

  it('signs out an erased account whose session had no sid', async () => {
    const idp = fakeIdp('test-user', 'Test User', { claims: { sid: undefined } });
    const store = new MemoryStore();
    const app = createApp({ store, config, fetch: idp.fetch });
    const session = await signIn(app);

    assert.deepEqual(await (await post(app, await idp.accountDataToken('erase'))).json(), { status: 'erased' });

    const me = await app(new Request(`${config.appOrigin}/api/me`, { headers: { cookie: session } }));
    assert.deepEqual(await me.json(), { user: null });
    assert.equal((await app(new Request(`${config.appOrigin}/api/projects`, { headers: { cookie: session } }))).status, 401);
  });

  it('erases the update bundles and assets in the bucket, and only theirs', async () => {
    const idp = fakeIdp('test-user', 'Test User');
    const store = new MemoryStore();
    const bucket = new MemoryBucket();
    const app = createApp({ store, config, fetch: idp.fetch, updates: { bucket } });
    const mine = await person(store, 'test-user', 'Test User');
    const other = await person(store, 'someone-else', 'Someone Else');
    const mineKeys = [
      `updates/${mine.project.id}/assets/${'a'.repeat(43)}`,
      `updates/${mine.project.id}/bundles/checkout/1.0.0/ios/1.0.0.json`,
    ];
    const otherKey = `updates/${other.project.id}/assets/${'b'.repeat(43)}`;
    for (const key of [...mineKeys, otherKey]) await bucket.put(key, 'x');
    const res = await post(app, await idp.accountDataToken('erase'));
    assert.deepEqual(await res.json(), { status: 'erased' });
    for (const key of mineKeys) assert.equal(bucket.objects.has(key), false, key);
    assert.equal(bucket.objects.has(otherKey), true);
  });

  it('revokes project keys before deleting update files and lets a retry finish after a bucket failure', async () => {
    const hex = (v: string) => createHash('sha256').update(v).digest('hex');
    const idp = fakeIdp('test-user', 'Test User');
    const store = new MemoryStore();
    const bucket = new MemoryBucket();
    const app = createApp({ store, config, fetch: idp.fetch, updates: { bucket } });
    const mine = await person(store, 'test-user', 'Test User');
    await store.setKey(mine.user.id, mine.project.id, 'read', hex(READ_KEY));
    await store.setKey(mine.user.id, mine.project.id, 'deploy', hex(DEPLOY_KEY));
    const assetKey = `updates/${mine.project.id}/assets/${'a'.repeat(43)}`;
    await bucket.put(assetKey, 'x');

    let seenRead: number | null = null;
    let seenDeploy: number | null = null;
    let failOnce = true;
    const realDelete = bucket.delete.bind(bucket);
    bucket.delete = async (key: string) => {
      if (seenRead === null) {
        seenRead = (await app(new Request(`${config.appOrigin}/api/records/${READ_KEY}/checkout.json`))).status;
        seenDeploy = (
          await app(new Request(`${config.appOrigin}/api/deploy/modules`, { headers: { authorization: `Bearer ${DEPLOY_KEY}` } }))
        ).status;
      }
      if (failOnce) {
        failOnce = false;
        throw new Error('r2 down');
      }
      return realDelete(key);
    };

    const first = await post(app, await idp.accountDataToken('erase'));
    assert.equal(first.status, 500);
    assert.equal(seenRead, 404);
    assert.equal(seenDeploy, 401);
    assert.equal(bucket.objects.has(assetKey), true);

    const retry = await post(app, await idp.accountDataToken('erase'));
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), { status: 'erased' });
    assert.equal(bucket.objects.has(assetKey), false);
    assert.equal(await store.findUser(ISSUER, 'test-user'), null);
  });

  it('acts on a token once', async () => {
    const { idp, store, app } = setUp();
    await person(store, 'test-user', 'Test User');
    const token = await idp.accountDataToken('check', { claims: { jti: 'once' } });
    assert.equal((await post(app, token)).status, 200);
    const again = await post(app, token);
    assert.equal(again.status, 400);
    assert.deepEqual(await again.json(), { error: 'invalid_request' });
  });

  it('needs no session and no Origin, because the signature is the proof', async () => {
    const { idp, store, app } = setUp();
    await person(store, 'test-user', 'Test User');
    const res = await post(app, await idp.accountDataToken('check'), { origin: 'https://evil.example' });
    assert.equal(res.status, 200);
  });

  it('gives one plain refusal for every bad request', async () => {
    const { idp, store, app } = setUp();
    await person(store, 'test-user', 'Test User');
    const good = await idp.accountDataToken('erase');
    const refused = [
      await post(app, 'a.b.c'),
      await post(app, await idp.accountDataToken('erase', { signWith: (await newKey()).privateKey })),
      await post(app, await idp.logoutToken('sid-1')),
      await post(app, [good, good]),
      await post(app, []),
      await app(new Request(ADDRESS, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })),
      await app(new Request(ADDRESS, { method: 'POST', headers: { 'content-type': FORM }, body: 'x'.repeat(20_000) })),
    ];
    for (const res of refused) {
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: 'invalid_request' });
    }
    // Nothing was erased by any of them.
    assert.deepEqual(await (await post(app, await idp.accountDataToken('check'))).json(), { status: 'clear' });
  });

  it('refuses a chunked body over the limit without reading it all', async () => {
    const { app } = setUp();
    let chunks = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunks >= 64) {
          controller.close();
          return;
        }
        chunks += 1;
        controller.enqueue(new Uint8Array(1024).fill(120));
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request(ADDRESS, {
      method: 'POST',
      headers: { 'content-type': FORM },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    assert.equal(request.headers.get('content-length'), null);
    const res = await app(request);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'invalid_request' });
    assert.equal(cancelled, true);
    assert.ok(chunks <= 18, `read ${chunks} chunks`);
  });

  it('is not an address for logout tokens', async () => {
    const { idp, app } = setUp();
    const res = await app(
      new Request(`${config.appOrigin}/api/auth/back-channel-logout`, {
        method: 'POST',
        headers: { 'content-type': FORM },
        body: new URLSearchParams({ logout_token: await idp.accountDataToken('erase') }).toString(),
      }),
    );
    assert.equal(res.status, 400);
  });

  it('does not answer a GET', async () => {
    const { app } = setUp();
    const res = await app(new Request(ADDRESS));
    assert.notEqual(res.status, 200);
  });
});
