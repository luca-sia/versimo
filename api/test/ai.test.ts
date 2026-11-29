import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';

import { MAX_DIFF_CHARS, reviewComment } from '../src/ai.js';
import { createApp, type Config } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';
import { sign } from '../src/session.js';

const ORIGIN = 'https://versimo.test';
const GOOD_KEY = 'sk-ant-api03-good-key-0123456789abcdef';
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

const config: Config = {
  issuer: 'https://accounts.example/api/auth',
  clientId: 'versimo',
  clientSecret: 'client-secret',
  sessionSecret: 'a-session-secret-that-is-long-enough-1234',
  appOrigin: ORIGIN,
  github: { appId: '123', slug: 'versimo', privateKey, webhookSecret: 'hook-secret', clientId: 'gh', clientSecret: 'gh-secret' },
};

interface Fake {
  diff: string;
  stop: string;
  messages: any[];
  reviews: { path: string; body: any }[];
  calls: string[];
}

function fakes(over: Partial<Fake> = {}) {
  const s: Fake = { diff: 'diff --git a/x.ts b/x.ts\n+const a = 1;\n', stop: 'end_turn', messages: [], reviews: [], calls: [], ...over };
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    s.calls.push(`${method} ${url.host}${url.pathname}`);
    if (url.host === 'api.anthropic.com') {
      const key = headers.get('x-api-key') ?? headers.get('authorization')?.replace(/^Bearer /, '');
      if (key !== GOOD_KEY) {
        return Response.json({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, { status: 401 });
      }
      if (url.pathname === '/v1/models') return Response.json({ data: [{ id: 'claude-haiku-5-5', type: 'model' }], has_more: false });
      if (url.pathname === '/v1/messages') {
        const body = JSON.parse(String(init?.body));
        s.messages.push({ body, beta: headers.get('anthropic-beta') });
        return Response.json({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: s.stop === 'refusal' ? [] : [{ type: 'text', text: 'Needs changes\n- x.ts:1 add a test' }],
          stop_reason: s.stop,
          usage: { input_tokens: 10, output_tokens: 5 },
        });
      }
    }
    if (url.host === 'api.github.com') {
      if (/^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
        return Response.json({ token: 'inst', expires_at: '2026-12-01T00:00:00Z' }, { status: 201 });
      }
      if (url.pathname === '/repos/acme/shop/pulls/7' && headers.get('accept') === 'application/vnd.github.diff') {
        return new Response(s.diff);
      }
      if (url.pathname === '/repos/acme/shop/pulls/7/reviews' && method === 'POST') {
        s.reviews.push({ path: url.pathname, body: JSON.parse(String(init?.body)) });
        return Response.json({ id: 1 });
      }
    }
    return new Response('{"message":"Not Found"}', { status: 404 });
  }) as typeof fetch;
  return { fetch: f, state: s };
}

async function setup(over: Partial<Fake> = {}) {
  const fake = fakes(over);
  const store = new MemoryStore();
  const user = await store.upsertUser({ issuer: config.issuer, subject: 'catalin', email: 'c@example.com', name: 'Catalin' });
  const project = await store.createProject(user.id, 'Shop');
  const token = await sign({ uid: user.id, name: 'Catalin', email: 'c@example.com' }, config.sessionSecret, 3600);
  const pending: Promise<unknown>[] = [];
  const app = createApp({ store, config, fetch: fake.fetch, waitUntil: (p) => pending.push(p) });
  const call = (method: string, path: string, body?: unknown) =>
    app(
      new Request(ORIGIN + path, {
        method,
        headers: { cookie: `versimo_session=${token}`, origin: ORIGIN, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  const hook = (event: string, payload: unknown) => {
    const raw = JSON.stringify(payload);
    return app(
      new Request(`${ORIGIN}/api/github/webhook`, {
        method: 'POST',
        headers: { 'x-github-event': event, 'x-hub-signature-256': `sha256=${createHmac('sha256', 'hook-secret').update(raw).digest('hex')}` },
        body: raw,
      }),
    );
  };
  const settle = () => Promise.all(pending.splice(0));
  return { store, user, project, call, hook, settle, fake: fake.state };
}

const pr = (over: Record<string, unknown> = {}) => ({
  action: 'opened',
  installation: { id: 42 },
  repository: { full_name: 'acme/shop' },
  pull_request: { number: 7, title: 'Faster checkout', body: 'Caches the cart', draft: false, author_association: 'MEMBER', head: { sha: 'abc123' } },
  ...over,
});

describe('own AI key', () => {
  it('checks the key with Anthropic, keeps it sealed and only shows a hint', async () => {
    const { call, project, store, user, fake } = await setup();
    const empty = await (await call('GET', `/api/projects/${project.id}/ai`)).json();
    assert.deepEqual(empty, { ai: null, qualities: { fast: { credits: 1 }, balanced: { credits: 4 }, best: { credits: 15 } } });

    const put = await call('PUT', `/api/projects/${project.id}/ai`, { quality: 'balanced', apiKey: GOOD_KEY });
    assert.equal(put.status, 200);
    const { ai } = await put.json();
    assert.equal(ai.quality, 'balanced');
    assert.equal(ai.ownKey, true);
    assert.ok(!JSON.stringify(ai).includes(GOOD_KEY));
    const stored = await store.getAi(user.id, project.id);
    assert.ok(stored && !stored.sealedKey.includes(GOOD_KEY));
    // Checking a key lists models, which costs nothing. No message was sent.
    assert.deepEqual(fake.calls, ['GET api.anthropic.com/v1/models']);
  });

  it('refuses a key Anthropic rejects, a bad shape and a bad quality', async () => {
    const { call, project } = await setup();
    const rejected = await call('PUT', `/api/projects/${project.id}/ai`, { quality: 'fast', apiKey: 'sk-ant-api03-wrong-key-0123456789abcdef' });
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).error, /did not accept/);
    assert.equal((await call('PUT', `/api/projects/${project.id}/ai`, { quality: 'fast', apiKey: 'nope' })).status, 400);
    assert.equal((await call('PUT', `/api/projects/${project.id}/ai`, { quality: 'premium', apiKey: GOOD_KEY })).status, 400);
    assert.equal((await call('PUT', `/api/projects/${project.id}/ai`, { quality: 'fast' })).status, 400);
  });

  it('changes the quality without sending the key again, and removes it', async () => {
    const { call, project, store, user } = await setup();
    await call('PUT', `/api/projects/${project.id}/ai`, { quality: 'fast', apiKey: GOOD_KEY });
    const put = await call('PUT', `/api/projects/${project.id}/ai`, { quality: 'best' });
    assert.equal((await put.json()).ai.quality, 'best');
    assert.equal((await call('DELETE', `/api/projects/${project.id}/ai`)).status, 204);
    assert.equal(await store.getAi(user.id, project.id), null);
  });
});

describe('AI review on pull requests', () => {
  async function ready(quality = 'balanced', over: Partial<Fake> = {}) {
    const ctx = await setup(over);
    await ctx.store.setGithub(ctx.user.id, ctx.project.id, { installationId: 42, repo: 'acme/shop' });
    await ctx.call('PUT', `/api/projects/${ctx.project.id}/ai`, { quality, apiKey: GOOD_KEY });
    return ctx;
  }

  it('reviews a team pull request with the picked model and posts a comment review', async () => {
    const { hook, settle, fake } = await ready('balanced');
    const res = await hook('pull_request', pr());
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { review: 'queued' });
    await settle();
    assert.equal(fake.messages.length, 1);
    const sent = fake.messages[0];
    assert.equal(sent.body.model, 'claude-sonnet-5-5');
    assert.deepEqual(sent.body.output_config, { effort: 'medium' });
    assert.equal(sent.body.fallbacks, 'default');
    assert.match(sent.beta, /server-side-fallback-2026-07-01/);
    assert.match(sent.body.messages[0].content, /Faster checkout[\s\S]*const a = 1/);
    assert.equal(fake.reviews.length, 1);
    assert.equal(fake.reviews[0]!.body.event, 'COMMENT');
    assert.equal(fake.reviews[0]!.body.commit_id, 'abc123');
    assert.match(fake.reviews[0]!.body.body, /^Needs changes[\s\S]*balanced quality, on your own Anthropic key/);
  });

  it('uses Haiku with no fallback for fast, and Opus for best', async () => {
    for (const [quality, model] of [['fast', 'claude-haiku-5-5'], ['best', 'claude-opus-5-5']] as const) {
      const { hook, settle, fake } = await ready(quality);
      await hook('pull_request', pr({ action: 'synchronize' }));
      await settle();
      assert.equal(fake.messages[0].body.model, model);
      assert.equal('fallbacks' in fake.messages[0].body, quality === 'best');
    }
  });

  it('skips drafts, outside contributors, closed pull requests and projects without a key', async () => {
    const { hook, settle, fake } = await ready();
    const base = pr();
    for (const payload of [
      { ...base, pull_request: { ...base.pull_request, draft: true } },
      { ...base, pull_request: { ...base.pull_request, author_association: 'NONE' } },
      { ...base, pull_request: { ...base.pull_request, author_association: 'FIRST_TIME_CONTRIBUTOR' } },
      { ...base, action: 'closed' },
      { ...base, repository: { full_name: 'acme/blog' } },
    ]) {
      assert.deepEqual(await (await hook('pull_request', payload)).json(), { ignored: true });
    }
    await settle();
    assert.equal(fake.messages.length, 0);

    const none = await setup();
    await none.store.setGithub(none.user.id, none.project.id, { installationId: 42, repo: 'acme/shop' });
    assert.deepEqual(await (await none.hook('pull_request', pr())).json(), { ignored: true });
  });

  it('does not send a diff that is too big, and says so on the pull request', async () => {
    const { hook, settle, fake } = await ready('fast', { diff: 'x'.repeat(MAX_DIFF_CHARS + 1) });
    await hook('pull_request', pr());
    await settle();
    assert.equal(fake.messages.length, 0);
    assert.match(fake.reviews[0]!.body.body, /too big for one AI review/);
  });

  it('says so when the model declines', async () => {
    const { hook, settle, fake } = await ready('best', { stop: 'refusal' });
    await hook('pull_request', pr());
    await settle();
    assert.match(fake.reviews[0]!.body.body, /could not be written/);
  });
});

describe('review comment', () => {
  it('names the quality and the own key on every comment', () => {
    assert.match(reviewComment({ kind: 'review', text: 'Looks good', model: 'm' }, 'fast'), /^Looks good\n\n<sub>Versimo AI review, fast quality/);
  });
});
