import assert from 'node:assert/strict';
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
};

async function setup() {
  const store = new MemoryStore();
  const mine = await store.upsertUser({ issuer: config.issuer, subject: 'cat', email: null, name: 'Cat' });
  const other = await store.upsertUser({ issuer: config.issuer, subject: 'dan', email: null, name: 'Dan' });
  const project = await store.createProject(mine.id, 'Shop');
  const app = createApp({ store, config, fetch: (async () => new Response('{}')) as typeof fetch });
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
    const lesson = await store.teachLesson(project.id, { kind: 'convention', text: `Taught ${id}`, path: null, replaces: null, source, repo: { id: 77, private: true } });
    assert.ok(lesson && typeof lesson === 'object');
    return lesson.id;
  };
  return { call: await as(mine), callOther: await as(other), teach };
}

describe('the review memory routes', () => {
  it('adds, lists, edits and deletes a lesson', async () => {
    const { call } = await setup();
    assert.deepEqual((await call('GET')).body, { lessons: [], settings: { teach: 'push', teachers: [], auto: [] } });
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
