import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';

import { createApp, type Config } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';
import { sign } from '../src/session.js';

const ORIGIN = 'https://versimo.test';
const config: Config = {
  issuer: 'https://accounts.example/api/auth',
  clientId: 'versimo',
  clientSecret: 'client-secret',
  sessionSecret: 'a-session-secret-that-is-long-enough-1234',
  appOrigin: ORIGIN,
  github: {
    appId: '1',
    slug: 'versimo',
    privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    webhookSecret: 'hook-secret',
    clientId: 'gh',
    clientSecret: 'gh-secret',
  },
  reviewMemory: true,
};
const SHOP = { installationId: 42, repo: 'acme/shop' };
/** GitHub, which knows one repository. `onRead` runs while it is asked about it. */
const github = (onRead: () => unknown) =>
  (async (input: string | URL | Request) => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input));
    if (pathname.endsWith('/access_tokens')) return Response.json({ token: 'inst', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    if (pathname !== '/repos/acme/shop') return new Response('{}', { status: 404 });
    await onRead();
    return Response.json({ id: 77, private: false });
  }) as typeof fetch;

async function setup(over: Partial<Config> = {}) {
  const gh: { onRead: () => unknown } = { onRead: () => {} };
  const store = new MemoryStore();
  const mine = await store.upsertUser({ issuer: config.issuer, subject: 'cat', email: null, name: 'Cat' });
  const other = await store.upsertUser({ issuer: config.issuer, subject: 'dan', email: null, name: 'Dan' });
  const project = await store.createProject(mine.id, 'Shop');
  const app = createApp({ store, config: { ...config, ...over }, fetch: github(() => gh.onRead()) });
  await store.setGithub(mine.id, project.id, SHOP);
  const as = async (user: { id: string; name: string | null }) => {
    const token = await sign({ uid: user.id, name: user.name, email: null }, config.sessionSecret, 3600);
    return async (method: string, path = '', body?: unknown) => {
      const res = await app(
        new Request(`${ORIGIN}/api/projects/${project.id}/memory${path}`, {
          method,
          headers: { cookie: `versimo_session=${token}`, origin: ORIGIN, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
      return { status: res.status, body: res.status === 204 ? null : await res.json() };
    };
  };
  const teach = async (id: number) => {
    const source = { id, url: `https://github.com/acme/shop/pull/7#discussion_r${id}`, login: 'dana' };
    await store.setMemorySettings(mine.id, project.id, { teach: 'push', teachers: [], auto: [] });
    const lesson = await store.teachLesson(project.id, { kind: 'convention', text: `Taught ${id}`, path: null, replaces: null, source, repo: { id: 77, private: true } }, { login: 'dana', permission: 'write', ...SHOP });
    assert.ok(lesson && typeof lesson === 'object');
    return lesson.id;
  };
  return { call: await as(mine), callOther: await as(other), teach, store, gh, link: (to: typeof SHOP | null) => store.setGithub(mine.id, project.id, to) };
}

describe('the review memory routes', () => {
  it('adds, lists, edits and deletes a lesson', async () => {
    const { call } = await setup();
    assert.deepEqual((await call('GET')).body, { lessons: [], settings: { teach: 'off', teachers: [], auto: [] } });
    const added = await call('POST', '', { text: ' Prices are in cents. ', kind: 'fact', path: 'src/pay/' });
    assert.equal(added.status, 201);
    const { lesson } = added.body;
    assert.deepEqual([lesson.text, lesson.path, lesson.status, lesson.approvedBy, lesson.source], ['Prices are in cents.', 'src/pay', 'live', 'Cat', null]);
    const edited = await call('PUT', `/${lesson.id}`, { text: 'Prices are in pence.', kind: 'fact' });
    assert.equal(edited.body.lesson.replaces, lesson.id);
    assert.equal((await call('GET')).body.lessons.length, 2);
    assert.equal((await call('DELETE', `/${edited.body.lesson.id}`)).status, 204);
    assert.equal((await call('DELETE', `/${edited.body.lesson.id}`)).status, 404);
  });

  it('adds no lesson without a linked repository, or when that changes on the way', async () => {
    const { call, link, gh } = await setup();
    const add = () => call('POST', '', { text: 'Prices are in cents.', kind: 'fact' });
    await link(null);
    assert.deepEqual(await add(), { status: 409, body: { error: 'Connect a repository first. Every lesson belongs to one.' } });
    await link(SHOP);
    gh.onRead = () => link({ installationId: 42, repo: 'acme/blog' });
    assert.deepEqual(await add(), { status: 409, body: { error: 'The repository was changed just now. Try again.' } });
    assert.deepEqual((await call('GET')).body.lessons, []);
    await link(SHOP);
    gh.onRead = () => {};
    assert.deepEqual((await add()).body.lesson.repo, { id: 77, private: false });
  });

  it('can only be read and deleted while it is not open', async () => {
    const { call, teach } = await setup({ reviewMemory: undefined });
    const id = await teach(1);
    assert.equal((await call('POST', '', { text: 'x', kind: 'fact' })).status, 503);
    assert.equal((await call('PUT', '/settings', { teach: 'push', teachers: [], auto: [] })).status, 503);
    assert.equal((await call('POST', `/${id}/answer`, { answer: 'yes' })).status, 503);
    assert.equal((await call('GET')).body.lessons.length, 1);
    assert.equal((await call('DELETE', `/${id}`)).status, 204);
  });

  it('takes yes, no, auto and amend for a held lesson, once', async () => {
    const { call, teach } = await setup();
    const answer = async (n: number, body: unknown) => {
      const id = await teach(n);
      const res = await call('POST', `/${id}/answer`, body);
      return { id, res };
    };
    const yes = await answer(1, { answer: 'yes' });
    assert.equal(yes.res.body.lesson.status, 'live');
    assert.equal((await call('POST', `/${yes.id}/answer`, { answer: 'no' })).status, 404);
    assert.equal((await answer(2, { answer: 'no' })).res.body.lesson.status, 'refused');
    assert.equal((await answer(3, { answer: 'amend', text: 'Better', kind: 'fact' })).res.body.lesson.text, 'Better');
    assert.equal((await answer(4, { answer: 'amend' })).res.status, 400);
    assert.equal((await answer(5, { answer: 'maybe' })).res.status, 400);
    assert.equal((await answer(6, { answer: 'auto' })).res.status, 200);
    assert.deepEqual((await call('GET')).body.settings.auto, ['convention']);
    // Auto can be switched off again.
    assert.equal((await call('PUT', '/settings', { teach: 'admin', teachers: [], auto: [] })).status, 200);
    assert.deepEqual((await call('GET')).body.settings, { teach: 'admin', teachers: [], auto: [] });
  });

  it('refuses a key, a bad setting, an unknown path and another method', async () => {
    const { call } = await setup();
    const secret = await call('POST', '', { text: `The key is ghp_${'aB3'.repeat(12)}`, kind: 'fact' });
    assert.equal(secret.status, 400);
    assert.ok(!JSON.stringify(secret.body).includes('ghp_'));
    assert.equal((await call('PUT', '/settings', { teach: 'all' })).status, 400);
    assert.equal((await call('GET', '/settings')).status, 405);
    assert.equal((await call('DELETE', '/not-an-id')).status, 404);
    assert.equal((await call('PATCH')).status, 405);
    assert.equal((await call('POST', '/00000000-0000-4000-8000-000000000999/other', {})).status, 404);
  });

  it('is closed to everyone but the owner', async () => {
    const { call, callOther, teach } = await setup();
    const id = await teach(1);
    for (const [method, path, body] of [
      ['GET', '', undefined],
      ['POST', '', { text: 'x', kind: 'fact' }],
      ['PUT', '/settings', { teach: 'push', teachers: [], auto: [] }],
      ['POST', `/${id}/answer`, { answer: 'yes' }],
      ['DELETE', `/${id}`, undefined],
    ] as const) {
      assert.equal((await callOther(method, path, body)).status, 404, `${method} ${path}`);
    }
    assert.equal((await call('GET')).body.lessons[0].status, 'held');
  });
});
