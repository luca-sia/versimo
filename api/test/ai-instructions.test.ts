import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MAX_INSTRUCTIONS_CHARS, reviewPrompt } from '../src/ai.js';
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
  const as = async (user: { id: string }) => {
    const token = await sign({ uid: user.id, name: 'x', email: null }, config.sessionSecret, 3600);
    return (method: string, body?: unknown) =>
      app(
        new Request(`${ORIGIN}/api/projects/${project.id}/ai-instructions`, {
          method,
          headers: { cookie: `versimo_session=${token}`, origin: ORIGIN, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
  };
  return { store, mine, other, project, call: await as(mine), callOther: await as(other) };
}

describe('AI review instructions', () => {
  it('saves, reads back and removes the text', async () => {
    const { call, store, mine, project } = await setup();
    assert.deepEqual(await (await call('GET')).json(), { instructions: null });
    const put = await call('PUT', { instructions: '  Check money maths first.  ' });
    assert.equal(put.status, 200);
    assert.deepEqual(await put.json(), { instructions: 'Check money maths first.' });
    assert.deepEqual(await (await call('GET')).json(), { instructions: 'Check money maths first.' });
    assert.equal(await store.aiInstructionsForProject(project.id), 'Check money maths first.');
    assert.equal((await call('DELETE')).status, 204);
    assert.equal(await store.getAiInstructions(mine.id, project.id), null);
  });

  it('takes exactly 4,000 characters and refuses more, empty or non text', async () => {
    const { call } = await setup();
    assert.equal((await call('PUT', { instructions: 'a'.repeat(MAX_INSTRUCTIONS_CHARS) })).status, 200);
    assert.equal((await call('PUT', { instructions: 'a'.repeat(MAX_INSTRUCTIONS_CHARS + 1) })).status, 400);
    assert.equal((await call('PUT', { instructions: '   ' })).status, 400);
    assert.equal((await call('PUT', { instructions: 7 })).status, 400);
    assert.equal((await call('PATCH', { instructions: 'x' })).status, 405);
  });

  it('counts characters, not UTF-16 units', async () => {
    const { call } = await setup();
    assert.equal((await call('PUT', { instructions: '😀'.repeat(MAX_INSTRUCTIONS_CHARS) })).status, 200);
  });

  it("never lets someone else read or change a project's instructions", async () => {
    const { call, callOther, store, mine, project } = await setup();
    await call('PUT', { instructions: 'Mine.' });
    assert.equal((await callOther('GET')).status, 404);
    assert.equal((await callOther('PUT', { instructions: 'Theirs.' })).status, 404);
    assert.equal((await callOther('DELETE')).status, 404);
    assert.equal(await store.getAiInstructions(mine.id, project.id), 'Mine.');
  });

  it('goes first in the review prompt, before the guide', () => {
    const prompt = reviewPrompt({
      repo: 'a/b',
      title: 't',
      body: '',
      diff: 'd',
      instructions: 'Look at money first.',
      guide: [{ path: 'AGENTS.md', text: 'guide text', cut: false }],
    });
    assert.ok(prompt.startsWith("The team's own instructions"));
    assert.equal(prompt.match(/come[s]? first/g)?.length, 1);
    assert.ok(prompt.indexOf('Look at money first.') < prompt.indexOf('guide text'));
    assert.ok(prompt.indexOf('guide text') < prompt.indexOf('Repository: a/b'));
  });

  it('adds nothing when there are none', () => {
    const base = { repo: 'a/b', title: 't', body: '', diff: 'd' };
    assert.equal(reviewPrompt({ ...base, instructions: '  ' }), reviewPrompt(base));
  });
});
