import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, it, mock } from 'node:test';

import { MAX_DIFF_CHARS, nextPatch, patchFits, reviewComment } from '../src/ai.js';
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
  /** What the model answers. A patch draft answers JSON. */
  reply: string;
  /** Files changed between the good and failed tags. */
  changed: string[];
  git: { method: string; path: string; body: any }[];
  messages: any[];
  reviews: { path: string; body: any }[];
  calls: string[];
  /** Makes the model call fail: an error status, a dropped connection or a timeout. */
  fail?: number | 'drop' | 'timeout';
}

function fakes(over: Partial<Fake> = {}) {
  const s: Fake = {
    diff: 'diff --git a/x.ts b/x.ts\n+const a = 1;\n',
    stop: 'end_turn',
    reply: 'Needs changes\n- x.ts:1 add a test',
    changed: ['src/billing.ts'],
    git: [],
    messages: [],
    reviews: [],
    calls: [],
    ...over,
  };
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
        s.messages.push({ body, beta: headers.get('anthropic-beta'), timeout: headers.get('x-stainless-timeout') });
        if (s.fail === 'drop') throw new TypeError('fetch failed');
        if (s.fail === 'timeout') throw new DOMException('This operation was aborted', 'AbortError');
        if (s.fail) return Response.json({ type: 'error', error: { type: 'api_error', message: 'no' } }, { status: s.fail });
        return Response.json({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: s.stop === 'refusal' ? [] : [{ type: 'text', text: s.reply }],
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
      if (url.pathname === '/repos/acme/shop/compare/billing/v2.4.0...billing/v2.5.0') {
        if (headers.get('accept') === 'application/vnd.github.diff') return new Response(s.diff);
        return Response.json({ files: [...s.changed.map((filename) => ({ filename, status: 'modified' })), { filename: 'old.ts', status: 'removed' }] });
      }
      if (url.pathname.startsWith('/repos/acme/shop/contents/') && url.searchParams.get('ref') === 'billing/v2.5.0') {
        return new Response(`// ${url.pathname.slice('/repos/acme/shop/contents/'.length)} at 2.5.0\nexport const total = (a) => a.price * a.qty;\n`);
      }
      if (url.pathname === '/repos/acme/shop' && method === 'GET') return Response.json({ default_branch: 'main' });
      if (url.pathname === '/repos/acme/shop/git/ref/heads/main') return Response.json({ object: { sha: 'base1' } });
      if (url.pathname === '/repos/acme/shop/git/commits/base1') return Response.json({ tree: { sha: 'tree1' } });
      if (url.pathname.startsWith('/repos/acme/shop/git/') || (url.pathname === '/repos/acme/shop/pulls' && method === 'POST')) {
        const body = JSON.parse(String(init?.body));
        s.git.push({ method, path: url.pathname, body });
        if (url.pathname.endsWith('/pulls')) return Response.json({ number: 9, html_url: 'https://github.com/acme/shop/pull/9', node_id: 'PR_9' }, { status: 201 });
        return Response.json({ sha: `sha${s.git.length}` }, { status: 201 });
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

async function setup(over: Partial<Fake> = {}, extra: Partial<Config> = {}) {
  const fake = fakes(over);
  const store = new MemoryStore();
  const user = await store.upsertUser({ issuer: config.issuer, subject: 'catalin', email: 'c@example.com', name: 'Catalin' });
  const project = await store.createProject(user.id, 'Shop');
  const token = await sign({ uid: user.id, name: 'Catalin', email: 'c@example.com' }, config.sessionSecret, 3600);
  const pending: Promise<unknown>[] = [];
  const app = createApp({ store, config: { ...config, ...extra }, fetch: fake.fetch, waitUntil: (p) => pending.push(p) });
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
  return { app, store, user, project, call, hook, settle, fake: fake.state };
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
    assert.ok(stored?.sealedKey && !stored.sealedKey.includes(GOOD_KEY));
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
    assert.match(reviewComment({ kind: 'review', text: 'Looks good', model: 'm' }, { quality: 'fast', apiKey: GOOD_KEY }), /^Looks good\n\n<sub>Versimo AI review, fast quality/);
  });
});

describe('AI patch drafts after a rollback', () => {
  const fix = JSON.stringify({
    summary: 'Guard against a missing quantity',
    files: [{ path: 'src/billing.ts', content: 'export const total = (a) => a.price * (a.qty ?? 1);\n' }],
  });

  async function rolledBack(over: Partial<Fake> = {}, opts: { key?: boolean; repo?: boolean } = {}) {
    const ctx = await setup({ reply: fix, ...over });
    if (opts.repo !== false) await ctx.store.setGithub(ctx.user.id, ctx.project.id, { installationId: 42, repo: 'acme/shop' });
    if (opts.key !== false) await ctx.call('PUT', `/api/projects/${ctx.project.id}/ai`, { quality: 'best', apiKey: GOOD_KEY });
    await ctx.call('POST', `/api/projects/${ctx.project.id}/modules`, { module: 'billing', last: '2.4.0', current: '2.5.0' });
    const res = await ctx.call('POST', `/api/projects/${ctx.project.id}/modules/billing/rollback`, { note: 'Checkout total was NaN' });
    return { ...ctx, res };
  }

  it('drafts a patch from the rolled back diff and opens it as a pull request without auto merge', async () => {
    const { res, settle, fake } = await rolledBack();
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.module.current, '2.4.0');
    assert.equal(out.patch, 'queued');
    await settle();

    assert.equal(fake.messages.length, 1);
    const sent = fake.messages[0].body;
    assert.equal(sent.model, 'claude-opus-5-5');
    assert.equal(sent.output_config.effort, 'high');
    assert.equal(sent.output_config.format.type, 'json_schema');
    const prompt: string = sent.messages[0].content;
    assert.match(prompt, /Failed version: 2\.5\.0[\s\S]*Rolled back to: 2\.4\.0[\s\S]*Checkout total was NaN/);
    assert.match(prompt, /=== src\/billing\.ts ===/);
    assert.doesNotMatch(prompt, /old\.ts/);

    const tree = fake.git.find((g) => g.path.endsWith('/git/trees'))!;
    assert.deepEqual(tree.body.tree.map((t: any) => t.path), ['src/billing.ts']);
    const ref = fake.git.find((g) => g.path.endsWith('/git/refs'))!;
    assert.equal(ref.body.ref, 'refs/heads/versimo/patch-billing-v2.5.1');
    const pull = fake.git.find((g) => g.path.endsWith('/pulls'))!;
    assert.equal(pull.body.title, 'billing v2.5.1: Guard against a missing quantity');
    assert.match(pull.body.body, /AI draft[\s\S]*Auto merge is off/);
    // No auto merge call.
    assert.ok(!fake.calls.some((c) => c.endsWith('/graphql')));
  });

  it('opens nothing when the model finds no safe fix or touches a file it was not shown', async () => {
    for (const reply of [
      JSON.stringify({ summary: 'Not enough to go on', files: [] }),
      JSON.stringify({ summary: 'x', files: [{ path: 'src/other.ts', content: 'x' }] }),
    ]) {
      const { settle, fake } = await rolledBack({ reply });
      await settle();
      assert.equal(fake.messages.length, 1);
      assert.equal(fake.git.length, 0);
    }
  });

  it('does not ask for a patch without a key or a repository, and the rollback still works', async () => {
    for (const opts of [{ key: false }, { repo: false }]) {
      const { res, settle, fake } = await rolledBack({}, opts);
      assert.equal(res.status, 200);
      assert.equal('patch' in (await res.json()), false);
      await settle();
      assert.equal(fake.messages.length, 0);
    }
  });

  it('drafts a patch on a free credit', async () => {
    const fake = fakes({ reply: fix });
    const store = new MemoryStore();
    const user = await store.upsertUser({ issuer: config.issuer, subject: 'free', email: 'f@example.com', name: 'Free' });
    const project = await store.createProject(user.id, 'Shop');
    await store.setGithub(user.id, project.id, { installationId: 42, repo: 'acme/shop' });
    await store.setAi(user.id, project.id, { quality: 'fast', sealedKey: null });
    const token = await sign({ uid: user.id, name: 'Free', email: 'f@example.com' }, config.sessionSecret, 3600);
    const app = createApp({ store, config: { ...config, aiCredits: { apiKey: GOOD_KEY, monthlyCap: 10 } }, fetch: fake.fetch });
    const post = (path: string, body: unknown) =>
      app(new Request(ORIGIN + path, { method: 'POST', headers: { cookie: `versimo_session=${token}`, origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    await post(`/api/projects/${project.id}/modules`, { module: 'billing', last: '2.4.0', current: '2.5.0' });
    await post(`/api/projects/${project.id}/modules/billing/rollback`, {});
    assert.equal(fake.state.messages[0].body.model, 'claude-haiku-5-5');
    assert.match(fake.state.git.find((g) => g.path.endsWith('/pulls'))!.body.body, /on a free credit/);
    assert.equal((await store.listAiCredits(user.id))[0]!.used, 1);
  });

  it('skips too many changed files without calling the model', async () => {
    const changed = Array.from({ length: 21 }, (_, i) => `src/f${i}.ts`);
    const { call, project, fake } = await rolledBack({ changed }, { key: true });
    // The automatic draft ran too. Ask again by hand and read the answer.
    fake.messages.length = 0;
    const res = await call('POST', `/api/projects/${project.id}/modules/billing/ai-patch`, {});
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { patch: { kind: 'too-big' } });
    assert.equal(fake.messages.length, 0);
  });

  it('asks again by hand and answers with the pull request', async () => {
    const { call, project, settle, fake } = await rolledBack();
    await settle();
    fake.git.length = 0;
    const res = await call('POST', `/api/projects/${project.id}/modules/billing/ai-patch`, { note: 'Still NaN for gift cards' });
    assert.deepEqual(await res.json(), { patch: { kind: 'pr', version: '2.5.1', number: 9, url: 'https://github.com/acme/shop/pull/9' } });
    assert.match(fake.messages.at(-1).body.messages[0].content, /Still NaN for gift cards/);
  });

  it('refuses a hand request with no key, no repository or no rollback', async () => {
    const none = await setup();
    await none.call('POST', `/api/projects/${none.project.id}/modules`, { module: 'billing', last: '2.4.0', current: '2.5.0' });
    const path = `/api/projects/${none.project.id}/modules/billing/ai-patch`;
    assert.match((await (await none.call('POST', path, {})).json()).error, /Anthropic API key/);
    await none.call('PUT', `/api/projects/${none.project.id}/ai`, { quality: 'fast', apiKey: GOOD_KEY });
    assert.match((await (await none.call('POST', path, {})).json()).error, /GitHub repository/);
    await none.store.setGithub(none.user.id, none.project.id, { installationId: 42, repo: 'acme/shop' });
    const res = await none.call('POST', path, {});
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /no rollback/);
  });
});

describe('next patch version', () => {
  it('bumps the patch and drops pre-release parts', () => {
    assert.equal(nextPatch('2.4.0'), '2.4.1');
    assert.equal(nextPatch('1.0.9-rc.1'), '1.0.10');
  });
});

describe('free AI credits', () => {
  const on = { aiCredits: { apiKey: GOOD_KEY, monthlyCap: 1000 } };
  const month = (at: Date) => `${at.toISOString().slice(0, 7)}-01`;
  /** Today plus one calendar month, on the first, which every month has. */
  const nextMonth = () => {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 12));
  };

  async function ready(extra: Partial<Config> = on, over: Partial<Fake> = {}) {
    const ctx = await setup(over, extra);
    await ctx.store.setGithub(ctx.user.id, ctx.project.id, { installationId: 42, repo: 'acme/shop' });
    const path = `/api/projects/${ctx.project.id}/ai`;
    const optIn = await ctx.call('PUT', path, { quality: 'fast' });
    const review = async (action = 'opened') => {
      const res = await ctx.hook('pull_request', pr({ action }));
      await ctx.settle();
      return res.json();
    };
    const use = async (n: number, owner = ctx.user.id, cap = 1000) => {
      for (let i = 0; i < n; i++) assert.ok(await ctx.store.takeAiCredit(owner, month(new Date()), 100, cap));
    };
    const used = async () => (await (await ctx.call('GET', path)).json()).credits.used;
    return { ...ctx, path, optIn, review, use, used };
  }

  it('is off unless switched on: no opt in, no credits shown and nothing sent', async () => {
    const { optIn, call, path, review, fake } = await ready({});
    assert.equal(optIn.status, 400);
    const got = await (await call('GET', path)).json();
    assert.equal(got.ai, null);
    assert.ok(!('credits' in got));
    assert.deepEqual(await review(), { ignored: true });
    assert.deepEqual(fake.calls, []);
  });

  it('stops using a saved opt in once switched off', async () => {
    const { store, user, project, hook, call, path, fake } = await ready({});
    await store.setAi(user.id, project.id, { quality: 'fast', sealedKey: null });
    assert.equal((await (await call('GET', path)).json()).ai, null);
    assert.deepEqual(await (await hook('pull_request', pr())).json(), { ignored: true });
    assert.deepEqual(fake.calls, []);
  });

  it('sends nothing for a project that has not asked for credits', async () => {
    const { store, user, project, hook, fake } = await setup({}, on);
    await store.setGithub(user.id, project.id, { installationId: 42, repo: 'acme/shop' });
    assert.deepEqual(await (await hook('pull_request', pr())).json(), { ignored: true });
    assert.deepEqual(fake.calls, []);
  });

  it('reviews on fast quality within the free limits and counts one credit', async () => {
    const { optIn, review, fake, used } = await ready();
    assert.deepEqual((await optIn.json()).ai, { quality: 'fast', keyHint: null, ownKey: false });
    assert.deepEqual(await review(), { review: 'queued' });
    assert.equal(fake.messages[0].body.model, 'claude-haiku-5-5');
    assert.equal(fake.messages[0].body.max_tokens, 8000);
    assert.match(fake.reviews[0]!.body.body, /on a free credit/);
    assert.equal(await used(), 1);
  });

  it('runs free credits at fast quality only', async () => {
    const { call, path } = await ready();
    assert.equal((await call('PUT', path, { quality: 'best' })).status, 400);
  });

  it('does not take a credit for a change that is too big', async () => {
    const { review, fake, used } = await ready(on, { diff: 'x'.repeat(100_001) });
    await review();
    assert.equal(fake.messages.length, 0);
    assert.match(fake.reviews[0]!.body.body, /too big/);
    assert.equal(await used(), 0);
  });

  it('counts the description towards the free size limit', async () => {
    const { hook, settle, fake } = await ready();
    const base = pr().pull_request;
    await hook('pull_request', pr({ pull_request: { ...base, body: 'x'.repeat(100_000) } }));
    await settle();
    assert.equal(fake.messages.length, 0);
    assert.match(fake.reviews[0]!.body.body, /too big/);
  });

  it('stops at 100 a month, says so once per pull request and starts again next month', async () => {
    const { review, use, fake, call, path } = await ready();
    await use(99);
    await review();
    assert.equal(fake.messages.length, 1);
    await review('reopened');
    await review('synchronize');
    assert.equal(fake.messages.length, 1);
    assert.equal(fake.reviews.length, 2);
    assert.match(fake.reviews[1]!.body.body, /used up/);
    assert.deepEqual((await (await call('GET', path)).json()).credits, { monthly: 100, used: 100, left: 0 });

    mock.timers.enable({ apis: ['Date'], now: nextMonth() });
    try {
      await review();
      assert.equal(fake.messages.length, 2);
    } finally {
      mock.timers.reset();
    }
  });

  it('stops quietly when everybody together reaches the cap', async () => {
    const { review, use, fake } = await ready({ aiCredits: { apiKey: GOOD_KEY, monthlyCap: 2 } });
    await use(2, 'somebody-else', 2);
    await review();
    assert.equal(fake.messages.length, 0);
    assert.equal(fake.reviews.length, 0);
  });

  it('gives the credit back when the model call fails', async () => {
    const { review, used, fake } = await ready({ aiCredits: { apiKey: 'sk-ant-api03-revoked-0123456789abcdef', monthlyCap: 5 } });
    const errors = mock.method(console, 'error', () => {});
    try {
      await review();
    } finally {
      errors.mock.restore();
    }
    assert.equal(fake.reviews.length, 0);
    assert.equal(await used(), 0);
  });

  async function quietly(work: () => Promise<unknown>) {
    const errors = mock.method(console, 'error', () => {});
    try {
      await work();
    } finally {
      errors.mock.restore();
    }
  }

  it('tries once and gives the credit back on an error answer', async () => {
    const { review, used, fake } = await ready(on, { fail: 529 });
    await quietly(review);
    assert.equal(fake.messages.length, 1);
    assert.equal(await used(), 0);
  });

  it('tries once and keeps the credit used when the connection drops', async () => {
    const { review, used, fake } = await ready(on, { fail: 'drop' });
    await quietly(review);
    assert.equal(fake.messages.length, 1);
    assert.equal(fake.messages[0].timeout, '22');
    assert.equal(await used(), 1);
  });

  it('keeps the credit used on a timeout and says so on the pull request', async () => {
    const { review, used, fake } = await ready(on, { fail: 'timeout' });
    await review();
    assert.equal(fake.messages.length, 1);
    assert.match(fake.reviews[0]!.body.body, /took too long/);
    assert.equal(await used(), 1);
  });

  it('limits dense text by bytes, not characters', async () => {
    for (const [body, sent] of [['漢'.repeat(30_000), 0], ['😀'.repeat(23_000), 0], ['漢'.repeat(29_000), 1]] as const) {
      const { hook, settle, fake } = await ready();
      await hook('pull_request', pr({ pull_request: { ...pr().pull_request, body } }));
      await settle();
      assert.equal(fake.messages.length, sent);
      if (sent) {
        const { system, messages } = fake.messages[0].body;
        assert.ok(Buffer.byteLength(system + messages[0].content) <= 90_000);
      }
    }
  });

  it('counts the note and file paths of a patch towards the limit', () => {
    const free = { quality: 'fast' as const, apiKey: GOOD_KEY, freeFor: 'someone' };
    const input = { repo: 'acme/shop', module: 'billing', failed: '2.5.0', good: '2.4.0', note: 'n', diff: 'd', files: [{ path: 'a.ts', content: 'c' }] };
    assert.ok(patchFits(free, input));
    assert.ok(!patchFits(free, { ...input, note: '漢'.repeat(30_000) }));
    assert.ok(!patchFits(free, { ...input, files: [{ path: '漢'.repeat(30_000), content: 'c' }] }));
  });

  it('prefers the saved own key and takes no credit', async () => {
    const { call, path, review, fake, used } = await ready();
    await call('PUT', path, { quality: 'balanced', apiKey: GOOD_KEY });
    await review();
    assert.equal(fake.messages[0].body.model, 'claude-sonnet-5-5');
    assert.equal(await used(), 0);
  });
});
