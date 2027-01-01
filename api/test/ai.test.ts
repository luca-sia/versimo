import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, it, mock } from 'node:test';

import {
  FREE_MAX_GUIDE_BYTES,
  FREE_MAX_INPUT_BYTES,
  FREE_SYSTEM,
  FREE_VERDICT_MAX_BYTES,
  MAX_DIFF_CHARS,
  MAX_GUIDE_BYTES,
  nextPatch,
  NO_POINTS,
  patchFits,
  POINTS_TO_CHECK,
  reviewComment,
  reviewFits,
  reviewPullRequest,
  reviewUnits,
  startOf,
  SYSTEM,
  TOO_SLOW,
} from '../src/ai.js';
import { createApp, type Config } from '../src/app.js';
import { githubApp } from '../src/github.js';
import { FREE_NEURONS_PER_DAY, openRouter, PATCH_MODEL, workersAi } from '../src/free-ai.js';
import { check, MAX_RUN_NEURONS, namesFinding, restBinding, REVIEW_CASES, verdictOf } from '../scripts/ai-check.js';
import { MemoryStore } from '../src/memory-store.js';
import type { PlanLimitsOf } from '../src/plan-limits.js';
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
  reviewMemory: true,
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
  /** Who wrote the review comment that a person answers. */
  pointBy?: string;
  /** What Versimo wrote in the threads of review comments. */
  replies: string[];
  /** GitHub answers 422 to a review with comments on lines. */
  refuseLines?: boolean;
  /** The comments on lines already on the pull request, or 'down' when GitHub cannot list them. */
  comments?: object[] | 'down';
  calls: string[];
  /** What each person may do in acme/shop. Anyone else can read, as in a public repo. */
  access: Record<string, string>;
  /** Guide files on the default branch. "broken" makes GitHub fail, "hang" makes it never answer. */
  guide: Record<string, string>;
  /** Status to answer from Anthropic /v1/messages, or 'network' to fail the call. */
  anthropicFail?: number | 'network';
  /** Makes the patch draft branch already exist on GitHub. */
  branchExists?: boolean;
  /** Which GitHub call should fail with 502, or 'network' on compare. */
  githubFail?: 'token' | 'compare' | 'file' | 'pr' | 'prNetwork' | 'pr-refused' | 'pr-missing' | 'network';
}

const stalled = new Set<(reason: unknown) => void>();

const stall = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    // An open request keeps the process alive. The timer inside AbortSignal.timeout does not.
    const open = setInterval(() => {}, 1000);
    const stop = (reason: unknown) => {
      clearInterval(open);
      stalled.delete(stop);
      reject(reason);
    };
    stalled.add(stop);
    const signal = init?.signal;
    if (!signal) {
      stop(new Error('A stalled request needs an abort signal.'));
      return;
    }
    if (signal.aborted) {
      stop(signal.reason);
      return;
    }
    signal.addEventListener('abort', () => stop(signal.reason), { once: true });
  });

function stopStalls() {
  for (const stop of [...stalled]) stop(new Error('A stalled request outlived its test.'));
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
    replies: [],
    calls: [],
    access: { catalin: 'write' },
    guide: {},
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
        if (s.anthropicFail === 'network') throw new TypeError('fetch failed');
        if (s.anthropicFail) {
          const type =
            s.anthropicFail === 401
              ? 'authentication_error'
              : s.anthropicFail === 403
                ? 'permission_error'
                : s.anthropicFail === 429
                  ? 'rate_limit_error'
                  : s.anthropicFail === 400
                    ? 'invalid_request_error'
                    : 'api_error';
          return Response.json(
            { type: 'error', error: { type, message: 'failed' } },
            { status: s.anthropicFail, headers: s.anthropicFail >= 500 || s.anthropicFail === 429 ? { 'retry-after': '0' } : {} },
          );
        }
        const body = JSON.parse(String(init?.body));
        s.messages.push({ body, beta: headers.get('anthropic-beta') });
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
        if (s.githubFail === 'token') return new Response('{}', { status: 502 });
        return Response.json({ token: 'inst', expires_at: '2026-12-01T00:00:00Z' }, { status: 201 });
      }
      const who = /^\/repos\/acme\/shop\/collaborators\/([^/]+)\/permission$/.exec(url.pathname);
      if (who) {
        const permission = s.access[decodeURIComponent(who[1]!)] ?? 'read';
        return permission === 'broken' ? new Response('{}', { status: 502 }) : Response.json({ permission });
      }
      if (url.pathname === '/repos/acme/shop/pulls/7' && headers.get('accept') === 'application/vnd.github.diff') {
        return new Response(s.diff);
      }
      if (url.pathname === '/repos/acme/shop/compare/billing/v2.4.0...billing/v2.5.0') {
        if (s.githubFail === 'network') throw new TypeError('fetch failed');
        if (s.githubFail === 'compare') return new Response('{}', { status: 502 });
        if (headers.get('accept') === 'application/vnd.github.diff') return new Response(s.diff);
        return Response.json({ files: [...s.changed.map((filename) => ({ filename, status: 'modified' })), { filename: 'old.ts', status: 'removed' }] });
      }
      if (url.pathname.startsWith('/repos/acme/shop/contents/') && url.searchParams.get('ref') === 'billing/v2.5.0') {
        if (s.githubFail === 'file') return new Response('{}', { status: 502 });
        return new Response(`// ${url.pathname.slice('/repos/acme/shop/contents/'.length)} at 2.5.0\nexport const total = (a) => a.price * a.qty;\n`);
      }
      if (url.pathname.startsWith('/repos/acme/shop/contents/') && !url.search) {
        const text = s.guide[url.pathname.slice('/repos/acme/shop/contents/'.length)];
        if (text === 'broken') return new Response('{}', { status: 502 });
        if (text === 'hang') return stall(init);
        if (text !== undefined) return new Response(text);
      }
      if (url.pathname === '/repos/acme/shop' && method === 'GET') return Response.json({ id: 77, private: true, default_branch: 'main' });
      if (url.pathname === '/repos/acme/shop/git/ref/heads/main') return Response.json({ object: { sha: 'base1' } });
      if (url.pathname === '/repos/acme/shop/git/commits/base1') return Response.json({ tree: { sha: 'tree1' } });
      if (url.pathname === '/repos/acme/shop/git/refs' && method === 'POST' && s.branchExists) {
        return Response.json({ message: 'Reference already exists' }, { status: 422 });
      }
      if (url.pathname.startsWith('/repos/acme/shop/git/') || (url.pathname === '/repos/acme/shop/pulls' && method === 'POST')) {
        if (s.githubFail === 'pr' && url.pathname.endsWith('/pulls')) return new Response('{}', { status: 502 });
        if (s.githubFail === 'prNetwork' && url.pathname.endsWith('/pulls')) throw new TypeError('fetch failed');
        if (s.githubFail === 'pr-refused' && url.pathname.endsWith('/pulls')) {
          return Response.json({ message: 'Validation Failed' }, { status: 422 });
        }
        if (s.githubFail === 'pr-missing' && url.pathname.endsWith('/pulls')) return new Response('{}', { status: 404 });
        const body = JSON.parse(String(init?.body));
        s.git.push({ method, path: url.pathname, body });
        if (url.pathname.endsWith('/pulls')) return Response.json({ number: 9, html_url: 'https://github.com/acme/shop/pull/9', node_id: 'PR_9' }, { status: 201 });
        return Response.json({ sha: `sha${s.git.length}` }, { status: 201 });
      }
      if (url.pathname === '/repos/acme/shop/pulls/comments/500') {
        return Response.json({ user: { login: s.pointBy ?? 'versimo[bot]', type: 'Bot' }, path: 'src/pay/card.ts', body: 'src/pay/card.ts:3 has no sign-in check' });
      }
      if (url.pathname === '/repos/acme/shop/pulls/7/comments/500/replies' && method === 'POST') {
        s.replies.push(JSON.parse(String(init?.body)).body);
        return Response.json({ id: 1 }, { status: 201 });
      }
      if (url.pathname === '/repos/acme/shop/pulls/7/comments' && method === 'GET') {
        return s.comments === 'down' ? Response.json({}, { status: 502 }) : Response.json(s.comments ?? []);
      }
      if (url.pathname === '/repos/acme/shop/pulls/7/reviews' && method === 'POST') {
        const body = JSON.parse(String(init?.body));
        if (s.refuseLines && body.comments) return Response.json({ message: 'Unprocessable Entity' }, { status: 422 });
        s.reviews.push({ path: url.pathname, body });
        return Response.json({ id: 1 });
      }
    }
    return new Response('{"message":"Not Found"}', { status: 404 });
  }) as typeof fetch;
  return { fetch: f, state: s };
}

async function setup(over: Partial<Fake> = {}, extra: Partial<Config> = {}, planLimits?: PlanLimitsOf) {
  const fake = fakes(over);
  const store = new MemoryStore();
  const user = await store.upsertUser({ issuer: config.issuer, subject: 'catalin', email: 'c@example.com', name: 'Catalin' });
  const project = await store.createProject(user.id, 'Shop');
  const token = await sign({ uid: user.id, name: 'Catalin', email: 'c@example.com' }, config.sessionSecret, 3600);
  const pending: Promise<unknown>[] = [];
  const app = createApp({ store, config: { ...config, ...extra }, fetch: fake.fetch, waitUntil: (p) => pending.push(p), planLimits });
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
  pull_request: {
    number: 7,
    title: 'Faster checkout',
    body: 'Caches the cart',
    draft: false,
    author_association: 'MEMBER',
    user: { login: 'catalin' },
    head: { sha: 'abc123' },
  },
  ...over,
});

describe('own AI key', () => {
  it('checks the key with Anthropic, keeps it sealed and only shows a hint', async () => {
    const { call, project, store, user, fake } = await setup();
    const empty = await (await call('GET', `/api/projects/${project.id}/ai`)).json();
    assert.deepEqual(empty, { ai: null, qualities: { fast: { credits: 2, fixCredits: 4 }, balanced: { credits: 30, fixCredits: 60 }, best: { credits: 60, fixCredits: 120 } } });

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
    assert.equal(sent.body.system, SYSTEM);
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
      { ...base, pull_request: { ...base.pull_request, author_association: 'NONE', user: { login: 'stranger' } } },
      { ...base, pull_request: { ...base.pull_request, author_association: 'FIRST_TIME_CONTRIBUTOR', user: { login: 'stranger' } } },
      { ...base, pull_request: { ...base.pull_request, user: undefined } },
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

  // Push access decides who is on the team, not author_association.
  it('puts a point on the line it names, and posts it all as one comment when GitHub refuses the lines', async () => {
    const diff = 'diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -0,0 +1 @@\n+const a = 1;\n';
    for (const refuseLines of [false, true]) {
      const { hook, settle, fake } = await ready('balanced', { diff, refuseLines });
      await hook('pull_request', pr());
      await settle();
      assert.equal(fake.reviews.length, 1);
      const { body, comments, event, commit_id } = fake.reviews[0]!.body;
      assert.equal(event, 'COMMENT');
      assert.equal(commit_id, 'abc123');
      assert.match(body, /balanced quality, on your own Anthropic key/);
      if (refuseLines) {
        assert.equal(comments, undefined);
        assert.match(body, /^Needs changes\n- x\.ts:1 add a test/);
      } else {
        assert.deepEqual(comments, [{ path: 'x.ts', line: 1, side: 'RIGHT', body: 'x.ts:1 add a test' }]);
        assert.match(body, /^Needs changes\n\n1 point is on the line it is about\./);
      }
    }
  });

  it('keeps a point in the review when its own earlier review commented on the line', async () => {
    const diff = 'diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -0,0 +1 @@\n+const a = 1;\n';
    const mine = { user: { login: 'versimo[bot]', type: 'Bot' }, path: 'x.ts', line: null, diff_hunk: '@@ -0,0 +1 @@\n+const a = 1;', body: 'No test' };
    const run = async (comments: Fake['comments']) => {
      const { hook, settle, fake } = await ready('balanced', { diff, comments });
      await hook('pull_request', pr());
      await settle();
      assert.equal(fake.reviews.length, 1);
      return fake.reviews[0]!.body;
    };
    const again = await run([mine]);
    assert.equal(again.comments, undefined);
    assert.match(again.body, /^Needs changes\n- x\.ts:1 add a test/);
    // A person's comment, a reply and a person who took the name do not count.
    const others = [{ ...mine, user: { login: 'dana', type: 'User' } }, { ...mine, in_reply_to_id: 1 }, { ...mine, user: { login: 'versimo[bot]', type: 'User' } }];
    assert.equal((await run(others)).comments.length, 1);
    // When GitHub cannot list them, or every page of 50 is full, it all goes in one comment.
    for (const unread of ['down', Array.from({ length: 100 }, () => others[0]!)] as const) {
      const { body, comments } = await run(unread);
      assert.equal(comments, undefined);
      assert.match(body, /^Needs changes\n- x\.ts:1 add a test/);
    }
  });

  it('reads the memory, says which lesson it used, and never quotes a private one in public', async () => {
    const source = { id: 1, url: 'https://github.com/acme/shop/pull/3#discussion_r1', login: 'dana' };
    const repo = { id: 77, private: true };
    for (const isPrivate of [true, false]) {
      const { hook, settle, fake, store, project, user, call } = await ready('balanced', { reply: 'Looks good\nLeft out because of lesson-1.' });
      await store.setMemorySettings(user.id, project.id, { teach: 'push', teachers: [], auto: [] });
      const teacher = { login: 'dana', permission: 'write' as const, installationId: 42, repo: 'acme/shop' };
      const held = await store.teachLesson(project.id, { kind: 'false-alarm', text: 'The checkout total is checked upstream.', path: null, replaces: null, source, repo }, teacher);
      assert.ok(held && typeof held === 'object');
      await store.teachLesson(project.id, { kind: 'fact', text: 'Still waiting about checkout.', path: null, replaces: null, source: { ...source, id: 2 }, repo }, teacher);
      const answered = await call('POST', `/api/projects/${project.id}/memory/${held.id}/answer`, { answer: 'yes' });
      assert.equal((await answered.json()).lesson.approvedBy, 'Catalin');
      const event = pr();
      await hook('pull_request', { ...event, pull_request: { ...event.pull_request, base: { repo: { id: 77, private: isPrivate } } } });
      await settle();
      const prompt = fake.messages[0].body.messages[0].content as string;
      assert.equal(prompt.includes('lesson-1: The checkout total is checked upstream.'), isPrivate);
      assert.ok(!prompt.includes('Still waiting'));
      assert.equal(/taught here/.test(fake.reviews[0]!.body.body), isPrivate);
      assert.equal((await store.listLessons(user.id, project.id)).length, 2);
    }
  });

  it('reviews a pull request when the author can push, whatever their association', async () => {
    for (const [association, permission] of [
      ['OWNER', 'admin'],
      ['MEMBER', 'write'],
      ['MEMBER', 'admin'],
      ['COLLABORATOR', 'write'],
      ['COLLABORATOR', 'admin'],
      ['CONTRIBUTOR', 'admin'],
      ['NONE', 'write'],
    ] as const) {
      const { hook, settle, fake } = await ready('fast', { access: { ada: permission } });
      const base = pr();
      const payload = { ...base, pull_request: { ...base.pull_request, author_association: association, user: { login: 'ada' } } };
      assert.deepEqual(await (await hook('pull_request', payload)).json(), { review: 'queued' });
      await settle();
      assert.ok(fake.calls.includes('GET api.github.com/repos/acme/shop/collaborators/ada/permission'));
      assert.equal(fake.reviews.length, 1);
    }
  });

  it('skips a pull request when the author cannot push, or GitHub does not say', async () => {
    for (const [association, permission] of [
      ['MEMBER', 'read'],
      ['COLLABORATOR', 'read'],
      ['MEMBER', 'broken'],
      ['CONTRIBUTOR', 'read'],
      ['CONTRIBUTOR', 'none'],
      ['CONTRIBUTOR', 'broken'],
    ] as const) {
      const { hook, settle, fake } = await ready('fast', { access: { 'eve[bot]': permission } });
      const base = pr();
      const payload = { ...base, pull_request: { ...base.pull_request, author_association: association, user: { login: 'eve[bot]' } } };
      const res = await hook('pull_request', payload);
      assert.equal(res.status, 202);
      assert.deepEqual(await res.json(), { ignored: true });
      await settle();
      assert.ok(fake.calls.includes('GET api.github.com/repos/acme/shop/collaborators/eve%5Bbot%5D/permission'));
      assert.equal(fake.messages.length, 0);
      assert.equal(fake.reviews.length, 0);
    }
  });

  it('asks GitHub about the author only for a project that has reviews on', async () => {
    const { hook, store, user, project, fake } = await setup();
    await store.setGithub(user.id, project.id, { installationId: 42, repo: 'acme/shop' });
    const base = pr();
    for (const association of ['MEMBER', 'CONTRIBUTOR']) {
      const payload = { ...base, pull_request: { ...base.pull_request, author_association: association, user: { login: 'ada' } } };
      assert.deepEqual(await (await hook('pull_request', payload)).json(), { ignored: true });
    }
    assert.deepEqual(fake.calls, []);
  });

  it('does not send a diff that is too big, and says so on the pull request', async () => {
    const { hook, settle, fake } = await ready('fast', { diff: 'x'.repeat(MAX_DIFF_CHARS + 1) });
    await hook('pull_request', pr());
    await settle();
    assert.equal(fake.messages.length, 0);
    assert.match(fake.reviews[0]!.body.body, /too big for one release check/);
  });

  it('says so when the model declines', async () => {
    const { hook, settle, fake } = await ready('best', { stop: 'refusal' });
    await hook('pull_request', pr());
    await settle();
    assert.match(fake.reviews[0]!.body.body, /could not be written/);
  });
});

describe('the repository guide in a review', () => {
  async function reviewed(guide: Record<string, string>, over: { diff?: string; free?: boolean; pull?: object; instructions?: string } = {}) {
    const ai = freeAi();
    const ctx = await setup({ guide, ...(over.diff === undefined ? {} : { diff: over.diff }) }, ai.aiCredits());
    await ctx.store.setGithub(ctx.user.id, ctx.project.id, { installationId: 42, repo: 'acme/shop' });
    await ctx.call('PUT', `/api/projects/${ctx.project.id}/ai`, over.free ? { quality: 'fast' } : { quality: 'balanced', apiKey: GOOD_KEY });
    if (over.instructions) await ctx.store.setAiInstructions(ctx.user.id, ctx.project.id, over.instructions);
    await ctx.hook('pull_request', pr({ pull_request: { ...pr().pull_request, ...over.pull } }));
    await ctx.settle();
    const messages = over.free ? ai.calls[0]?.input.messages : ctx.fake.messages[0]?.body.messages;
    return { ...ctx, prompt: messages?.at(-1).content as string, system: messages?.[0].content as string, comment: ctx.fake.reviews[0]?.body.body as string };
  }

  it('sends the reviewer files and the first agent file, before the change, and names them on the comment', async () => {
    for (const free of [false, true]) {
      const { prompt, comment } = await reviewed(
        { '.versimo/review.md': 'Money is in pence.', '.versimo/memory.md': 'The cart cache was dropped in 2.3.', 'AGENTS.md': 'Use pnpm.', 'CLAUDE.md': 'Repeats AGENTS.' },
        { free },
      );
      assert.match(prompt, /=== \.versimo\/review\.md ===\nMoney is in pence\.[\s\S]*memory\.md ===\nThe cart[\s\S]*=== AGENTS\.md ===\nUse pnpm\.[\s\S]*End of the guide[\s\S]*Faster checkout/);
      assert.doesNotMatch(prompt, /Repeats AGENTS/);
      assert.match(comment, /Read \.versimo\/review\.md, \.versimo\/memory\.md, AGENTS\.md\./);
    }
  });

  it('sends the saved instructions first, ahead of the guide, on a key and on free credits', async () => {
    for (const free of [false, true]) {
      const { prompt } = await reviewed({ 'AGENTS.md': 'Use pnpm.' }, { free, instructions: 'Check money first.' });
      assert.match(prompt, /^The team's own instructions[\s\S]*=== Instructions ===\nCheck money first\.\n=== End of the instructions ===[\s\S]*=== AGENTS\.md ===[\s\S]*Faster checkout/);
    }
  });

  it('falls back to AGENT.md, then CLAUDE.md, and passes over an empty file', async () => {
    assert.match((await reviewed({ 'AGENT.md': 'One.', 'CLAUDE.md': 'Two.' })).comment, /Read AGENT\.md\./);
    assert.match((await reviewed({ 'AGENTS.md': ' \n', 'CLAUDE.md': 'Two.' })).comment, /Read CLAUDE\.md\./);
  });

  it('reads the default branch only, even when the pull request names another base', async () => {
    const { fake } = await reviewed({ 'AGENTS.md': 'Use pnpm.' }, { pull: { base: { ref: 'mine', sha: 'def456' } } });
    // The fake answers only a request with no ref, which GitHub takes as the default branch.
    assert.match(fake.reviews[0]!.body.body, /Read AGENTS\.md/);
  });

  it('sends the same prompt as before when the repository has no guide', async () => {
    const { prompt, comment } = await reviewed({});
    assert.match(prompt, /^Repository: acme\/shop\nTitle: Faster checkout/);
    assert.doesNotMatch(comment, /Read /);
  });

  it('still reviews when GitHub fails or stalls on the guide', async () => {
    const errors = mock.method(console, 'error', () => {});
    try {
      for (const bad of ['broken', 'hang']) {
        const { prompt, comment } = await reviewed({ 'AGENTS.md': bad, 'CLAUDE.md': 'Two.' });
        assert.match(prompt, /^Repository:/);
        assert.match(comment, /^Needs changes/);
        const logged = String(errors.mock.calls.at(-1)!.arguments[0]);
        assert.match(logged, /ai_review_guide/);
        if (bad === 'hang') assert.match(logged, /TimeoutError/);
      }
    } finally {
      errors.mock.restore();
      stopStalls();
    }
  });

  it('ends the guide timeout while getting the installation token', async () => {
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (/^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) return stall(init);
      return new Response('{}', { status: 404 });
    }) as typeof globalThis.fetch;
    const app = githubApp(config.github!, fetch);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const out = await Promise.race([
        app.defaultBranchFiles(42, 'acme/shop', ['AGENTS.md'], MAX_GUIDE_BYTES).then(
          () => 'read',
          (error: unknown) => error,
        ),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve('waited'), 8000);
        }),
      ]);
      assert.ok(out instanceof Error, `expected the guide timeout to end the wait, got ${String(out)}`);
      assert.equal((out as { code?: string }).code, 'SOURCE_ERROR');
      assert.match(out.message, /timeout|abort/i);
    } finally {
      clearTimeout(timer);
      stopStalls();
    }
  });

  it('cuts a long guide at a whole line and says so', async () => {
    const line = 'Prices are whole pence.\n';
    for (const [free, max] of [[false, MAX_GUIDE_BYTES], [true, FREE_MAX_GUIDE_BYTES]] as const) {
      const { prompt, comment } = await reviewed({ '.versimo/review.md': 'First rule.', 'AGENTS.md': line.repeat(20_000) }, { free });
      const sent = prompt.split('=== AGENTS.md (start only) ===\n')[1]!.split('\n\n=== End of the guide')[0]!;
      assert.ok(Buffer.byteLength(sent) <= max && Buffer.byteLength(sent) > max - 100);
      assert.ok(sent.endsWith('whole pence.'));
      assert.match(comment, /Read \.versimo\/review\.md, the start of AGENTS\.md\./);
    }
  });

  it('gives way to the change on free credits: cut to the room left, then left out', async () => {
    const guide = { 'AGENTS.md': 'Prices are whole pence.\n'.repeat(1000) };
    const bare = await reviewed({}, { free: true, diff: '' });
    const taken = Buffer.byteLength(bare.system + bare.prompt);
    for (const [left, read] of [[3_000, true], [100, false], [0, false]] as const) {
      const { system, prompt, comment } = await reviewed(guide, { free: true, diff: 'x'.repeat(FREE_MAX_INPUT_BYTES - taken - left) });
      assert.ok(Buffer.byteLength(system + prompt) <= FREE_MAX_INPUT_BYTES);
      assert.ok(comment.startsWith(NO_POINTS));
      assert.equal(/the start of AGENTS\.md/.test(comment), read);
    }
  });

  it('cuts on a character boundary', () => {
    assert.equal(startOf('漢漢', 5), '漢');
    assert.equal(startOf('漢漢', 6), '漢漢');
    assert.equal(startOf('one\ntwo', 5), 'one');
    assert.equal(startOf('one', 0), '');
    assert.equal(startOf('one', -5), '');
  });
});

describe('review comment', () => {
  it('names the quality and the own key on every comment', () => {
    assert.match(reviewComment({ kind: 'review', text: 'Looks good', model: 'm' }, { quality: 'fast', apiKey: GOOD_KEY }), /^Looks good\n\n<sub>Versimo release check, fast quality/);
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

  it('answers 400 with a clear reason when the draft branch already exists', async () => {
    const { call, project, settle, fake } = await rolledBack();
    await settle();
    fake.branchExists = true;
    const res = await call('POST', `/api/projects/${project.id}/modules/billing/ai-patch`, {});
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /versimo\/patch-billing-v2\.5\.1/);
    assert.match(body.error, /already exists/);
    assert.match(body.error, /Closing the old pull request does not delete its branch/);
    assert.match(body.error, /delete its branch before retrying/);
    assert.doesNotMatch(body.error, /Could not reach GitHub/);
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

  it('answers with a none reason when GitHub is missing the module tags', async () => {
    const { call, project, settle } = await rolledBack();
    await settle();
    await call('POST', `/api/projects/${project.id}/modules`, { module: 'checkout', last: '1.0.0', current: '1.1.0' });
    await call('POST', `/api/projects/${project.id}/modules/checkout/rollback`, {});
    await settle();
    const res = await call('POST', `/api/projects/${project.id}/modules/checkout/ai-patch`, {});
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.patch.kind, 'none');
    assert.match(body.patch.reason, /checkout\/v1\.0\.0/);
    assert.match(body.patch.reason, /checkout\/v1\.1\.0/);
  });

  it('answers 400 when the customer Anthropic key was revoked or denied', async () => {
    for (const status of [401, 403]) {
      const { call, project, settle, fake } = await rolledBack();
      await settle();
      fake.anthropicFail = status;
      const res = await call('POST', `/api/projects/${project.id}/modules/billing/ai-patch`, {});
      assert.equal(res.status, 400, String(status));
      assert.match((await res.json()).error, /API key/);
    }
  });

  it('gives the reason, not an outage, when GitHub refuses the pull request', async () => {
    for (const [githubFail, reason] of [
      ['pr-refused', /422 Validation Failed/],
      ['pr-missing', /not found/],
    ] as const) {
      const { call, project, settle, fake } = await rolledBack();
      await settle();
      fake.githubFail = githubFail;
      const res = await call('POST', `/api/projects/${project.id}/modules/billing/ai-patch`, {});
      assert.equal(res.status, 400, githubFail);
      assert.match((await res.json()).error, reason);
    }
  });

  it('says when Anthropic refuses or limits a hand patch draft', async () => {
    for (const [status, answer, reason] of [
      [400, 400, /refused the request/],
      [429, 502, /limiting requests/],
    ] as const) {
      const { call, project, settle, fake } = await rolledBack();
      await settle();
      fake.anthropicFail = status;
      const res = await call('POST', `/api/projects/${project.id}/modules/billing/ai-patch`, {});
      assert.equal(res.status, answer, String(status));
      assert.match((await res.json()).error, reason);
    }
  });

  it('logs the original error behind a failed hand patch draft', async (t) => {
    const { call, project, settle, fake } = await rolledBack();
    await settle();
    const log = t.mock.method(console, 'error', () => {});
    fake.githubFail = 'compare';
    await call('POST', `/api/projects/${project.id}/modules/billing/ai-patch`, {});
    const lines = log.mock.calls.map((c) => String(c.arguments[0]));
    assert.ok(lines.some((l) => l.includes('ai_patch_github')), lines.join('\n'));
  });

  it('answers 502 on GitHub and Anthropic outages during a hand patch draft', async () => {
    for (const githubFail of ['token', 'compare', 'file', 'pr', 'prNetwork', 'network'] as const) {
      const { call, project, settle, fake } = await rolledBack();
      await settle();
      fake.githubFail = githubFail;
      const res = await call('POST', `/api/projects/${project.id}/modules/billing/ai-patch`, {});
      assert.equal(res.status, 502, githubFail);
      assert.match((await res.json()).error, /GitHub/);
    }
    for (const anthropicFail of [502, 'network'] as const) {
      const { call, project, settle, fake } = await rolledBack();
      await settle();
      fake.anthropicFail = anthropicFail;
      const res = await call('POST', `/api/projects/${project.id}/modules/billing/ai-patch`, {});
      assert.equal(res.status, 502, String(anthropicFail));
      assert.match((await res.json()).error, /Anthropic/);
    }
  });
});

describe('next patch version', () => {
  it('bumps the patch and drops pre-release parts', () => {
    assert.equal(nextPatch('2.4.0'), '2.4.1');
    assert.equal(nextPatch('1.0.9-rc.1'), '1.0.10');
  });
});

/** A stand in for the Workers AI binding. */
function freeAi(over: { reply?: string; finish?: string; fail?: 'error' | 'hang'; raw?: unknown } = {}) {
  const calls: { model: string; input: any }[] = [];
  const state = { ...over };
  const binding = {
    run: async (model: string, input: Record<string, unknown>) => {
      calls.push({ model, input });
      if (state.fail === 'error') throw new Error('upstream');
      if (state.fail === 'hang') await new Promise(() => {});
      if ('raw' in state) return state.raw;
      return {
        choices: [{ message: { content: state.reply ?? 'Looks good' }, finish_reason: state.finish ?? 'stop' }],
        usage: { prompt_tokens: 10_000, completion_tokens: 1_000 },
      };
    },
  };
  return { calls, state, binding, aiCredits: (dailyCap = 8000, timeoutMs?: number) => ({ aiCredits: { model: workersAi(binding, timeoutMs), dailyCap } }) };
}

describe('learning from answers to review comments', () => {
  const LESSON = JSON.stringify({ lesson: { text: 'The gateway checks sign-in before src/pay runs.', kind: 'false-alarm', path: 'src/pay', replaces: null } });
  const answer = (over: Record<string, unknown> = {}, event: Record<string, unknown> = {}) => ({
    action: 'created',
    installation: { id: 42 },
    repository: { id: 77, full_name: 'acme/shop', private: true },
    pull_request: { number: 7 },
    comment: {
      id: 501,
      in_reply_to_id: 500,
      user: { login: 'catalin', type: 'User' },
      body: 'The gateway already checks this for every payment route.',
      html_url: 'https://github.com/acme/shop/pull/7#discussion_r501',
      ...over,
    },
    ...event,
  });
  const PUSH = { teach: 'push' as const, teachers: [], auto: [] };
  async function ready(over: Partial<Fake> = {}) {
    const ctx = await setup({ reply: LESSON, ...over });
    await ctx.store.setGithub(ctx.user.id, ctx.project.id, { installationId: 42, repo: 'acme/shop' });
    await ctx.store.setMemorySettings(ctx.user.id, ctx.project.id, PUSH);
    await ctx.call('PUT', `/api/projects/${ctx.project.id}/ai`, { quality: 'best', apiKey: GOOD_KEY });
    const send = async (payload: unknown) => {
      const res = await (await ctx.hook('pull_request_review_comment', payload)).json();
      await ctx.settle();
      return res;
    };
    return { ...ctx, send, lessons: () => ctx.store.listLessons(ctx.user.id, ctx.project.id) };
  }

  it('asks no model until the owner turns learning on, on a project that already has AI reviews', async () => {
    const { send, lessons, fake, store, user, project } = await ready();
    await store.setMemorySettings(user.id, project.id, await setup().then((fresh) => fresh.store.memorySettings(fresh.project.id)));
    await send(answer());
    assert.equal(fake.messages.length, 0);
    assert.deepEqual(fake.replies, []);
    assert.deepEqual(await lessons(), []);
  });

  it('holds the lesson, says so in the thread, and learns once from one comment', async () => {
    const { send, lessons, fake } = await ready();
    assert.deepEqual(await send(answer()), { learning: 'queued' });
    const [held] = await lessons();
    assert.equal(held!.status, 'held');
    assert.deepEqual([held!.text, held!.kind, held!.path], ['The gateway checks sign-in before src/pay runs.', 'false-alarm', 'src/pay']);
    assert.deepEqual(held!.source, { url: 'https://github.com/acme/shop/pull/7#discussion_r501', login: 'catalin' });
    assert.deepEqual(held!.repo, { id: 77, private: true });
    // The cheapest model does this, whatever the quality of the reviews.
    assert.equal(fake.messages[0].body.model, 'claude-haiku-5-5');
    assert.match(fake.messages[0].body.messages[0].content, /has no sign-in check[\s\S]*already checks this/);
    assert.equal(fake.replies.length, 1);
    assert.match(fake.replies[0]!, /^Noted, and not used until the project's owner says yes: “The gateway checks/);
    assert.doesNotMatch(fake.replies[0]!, /\/app/);
    await send(answer());
    assert.equal((await lessons()).length, 1);
    assert.equal(fake.replies.length, 1);
    assert.equal(fake.messages.length, 1);
  });

  it('pays once for a reply that teaches nothing and arrives twice at the same moment', async () => {
    const { hook, settle, lessons, fake } = await ready({ reply: '{"lesson": null}' });
    await Promise.all([answer(), answer()].map((payload) => hook('pull_request_review_comment', payload)));
    await settle();
    assert.equal(fake.messages.length, 1);
    assert.deepEqual(await lessons(), []);
  });

  it('replaces an older lesson at once when its kind is on auto', async () => {
    const reply = JSON.stringify({ lesson: { text: 'The gateway checks sign-in, but not for refunds.', kind: 'fact', path: null, replaces: 1 } });
    const { send, lessons, store, user, project, fake } = await ready({ reply });
    const old = await store.addLesson(user.id, project.id, { kind: 'fact', text: 'The gateway checks sign-in.', path: 'src/pay' }, { installationId: 42, repo: 'acme/shop' }, { id: 77, private: true }, null);
    assert.ok(old && typeof old === 'object');
    await store.setMemorySettings(user.id, project.id, { teach: 'push', teachers: [], auto: ['fact'] });
    await send(answer());
    assert.match(fake.messages[0].body.messages[0].content, /1\. The gateway checks sign-in\./);
    assert.deepEqual((await lessons()).map((l) => [l.status, l.replaces]), [['live', old.id], ['replaced', null]]);
    assert.match(fake.replies[0]!, /^Noted for later release checks/);
    assert.doesNotMatch(fake.replies[0]!, /\/app/);
  });

  it('learns only from people the project lets teach, and never from outsiders', async () => {
    const access = { catalin: 'write', boss: 'admin', reader: 'read' };
    for (const [teach, teachers, who, learns] of [
      ['push', [], 'catalin', true],
      ['push', [], 'reader', false],
      ['push', [], 'stranger', false],
      ['admin', [], 'catalin', false],
      ['admin', [], 'boss', true],
      ['off', [], 'boss', false],
      ['named', ['catalin'], 'Catalin', true],
      ['named', ['catalin'], 'boss', false],
      ['named', ['reader'], 'reader', false],
    ] as const) {
      const { send, lessons, store, user, project, fake } = await ready({ access: { ...access, Catalin: 'write' } });
      await store.setMemorySettings(user.id, project.id, { teach, teachers: [...teachers], auto: [] });
      await send(answer({ user: { login: who, type: 'User' } }));
      assert.equal((await lessons()).length, learns ? 1 : 0, `${teach} ${who}`);
      assert.equal(fake.messages.length, learns ? 1 : 0);
    }
  });

  async function onCredits(primary: () => Promise<string>, asked: string[] = []) {
    const model = (name: string, run: () => Promise<string>) => ({ units: () => 0, run: async () => (asked.push(name), { text: await run(), cutOff: false }) });
    const ctx = await setup({}, { aiCredits: { model: model('main', primary), backup: model('backup', async () => LESSON), dailyCap: 8000 } });
    await ctx.store.setMemorySettings(ctx.user.id, ctx.project.id, PUSH);
    await ctx.store.setGithub(ctx.user.id, ctx.project.id, { installationId: 42, repo: 'acme/shop' });
    await ctx.call('PUT', `/api/projects/${ctx.project.id}/ai`, { quality: 'fast' });
    const send = async (payload: unknown) => {
      await ctx.hook('pull_request_review_comment', payload);
      await ctx.settle();
      return ctx.store.listLessons(ctx.user.id, ctx.project.id);
    };
    return { ...ctx, send, asked };
  }

  it('never sends the thread of a private repository to the backup provider', async () => {
    const errors = mock.method(console, 'error', () => {});
    try {
      for (const [priv, models] of [[true, ['main']], [false, ['main', 'backup']]] as const) {
        const { send, asked } = await onCredits(() => Promise.reject(new Error('upstream')));
        const lessons = await send(answer({}, { repository: { id: 77, full_name: 'acme/shop', private: priv } }));
        assert.deepEqual(asked, models);
        assert.equal(lessons.length, priv ? 0 : 1);
      }
    } finally {
      errors.mock.restore();
    }
  });

  it('learns nothing when the owner took the right to teach away while the model was reading', async () => {
    const ctx = await onCredits(async () => {
      await ctx.store.setMemorySettings(ctx.user.id, ctx.project.id, { teach: 'admin', teachers: [], auto: ['false-alarm'] });
      return LESSON;
    });
    assert.deepEqual(await ctx.send(answer()), []);
    assert.deepEqual(ctx.asked, ['main']);
  });

  it('stops when the owner turns learning off or unlinks while GitHub is asked about the person', async () => {
    for (const change of ['off', 'unlink'] as const) {
      for (const [lookup, paid] of [[1, 0], [2, 1]] as const) {
        let lookups = 0;
        const access = {
          get catalin() {
            if (++lookups === lookup) void (change === 'off' ? store.setMemorySettings(user.id, project.id, { teach: 'off', teachers: [], auto: ['false-alarm'] }) : store.setGithub(user.id, project.id, null));
            return 'write';
          },
        };
        const { send, lessons, store, user, project, fake } = await ready({ access });
        await store.setMemorySettings(user.id, project.id, { ...PUSH, auto: ['false-alarm'] });
        await send(answer());
        assert.equal(lookups, lookup);
        assert.equal(fake.messages.length, paid, `${change} ${lookup}`);
        assert.deepEqual(await lessons(), []);
        assert.deepEqual(fake.replies, []);
      }
    }
  });

  it('learns nothing while the memory is not open', async () => {
    const { hook, settle, store, user, project, fake, call } = await setup({ reply: LESSON }, { reviewMemory: false });
    await store.setGithub(user.id, project.id, { installationId: 42, repo: 'acme/shop' });
    await store.setMemorySettings(user.id, project.id, PUSH);
    await call('PUT', `/api/projects/${project.id}/ai`, { quality: 'best', apiKey: GOOD_KEY });
    assert.deepEqual(await (await hook('pull_request_review_comment', answer())).json(), { ignored: true });
    await settle();
    assert.equal(fake.messages.length, 0);
  });

  it('learns nothing when the repository was unlinked while the model was reading', async () => {
    const ctx = await onCredits(async () => {
      await ctx.store.setGithub(ctx.user.id, ctx.project.id, { installationId: 42, repo: 'acme/blog' });
      return LESSON;
    });
    assert.deepEqual(await ctx.send(answer()), []);
    assert.deepEqual(ctx.asked, ['main']);
  });

  it('remembers the linked repository of a lesson the owner types in, and saves nothing when GitHub is down', async () => {
    const { call, project, fake } = await ready();
    const add = () => call('POST', `/api/projects/${project.id}/memory`, { text: 'Prices are in cents.', kind: 'fact' });
    assert.deepEqual((await (await add()).json()).lesson.repo, { id: 77, private: true });
    fake.githubFail = 'token';
    assert.equal((await add()).status, 502);
  });

  it('asks no model about bots, short answers, edits, new threads and answers to someone else', async () => {
    const { send, fake } = await ready();
    for (const payload of [
      answer({ user: { login: 'versimo[bot]', type: 'Bot' } }),
      answer({ body: 'Fixed, thanks!' }),
      answer({ body: '> The gateway already checks this for every route.\n\nOk' }),
      answer({ in_reply_to_id: undefined }),
      answer({}, { action: 'edited' }),
      answer({}, { repository: { id: 78, full_name: 'acme/blog' } }),
    ]) {
      assert.deepEqual(await send(payload), { ignored: true });
    }
    fake.pointBy = 'coderabbitai[bot]';
    await send(answer());
    assert.equal(fake.messages.length, 0);
    assert.equal(fake.replies.length, 0);
  });

  it('says nothing when there is no lesson, or the model answers with something else', async () => {
    const secret = JSON.stringify({ lesson: { text: `Use the key ghp_${'aB3'.repeat(12)}`, kind: 'fact', path: null } });
    for (const reply of ['{"lesson": null}', 'No lesson here', '[]', '{"lesson": {"text": "x", "kind": "rule"}}', secret]) {
      const { send, lessons, fake } = await ready({ reply });
      await send(answer());
      assert.equal(fake.messages.length, 1);
      assert.deepEqual(await lessons(), []);
      assert.deepEqual(fake.replies, []);
    }
  });
});

describe('free AI credits', () => {
  const month = (at: Date) => `${at.toISOString().slice(0, 7)}-01`;
  const day = () => new Date().toISOString().slice(0, 10);
  /** Today plus one calendar month, on the first, which every month has. */
  const nextMonth = () => {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 12));
  };

  async function ready(extra?: Partial<Config>, over: Partial<Fake> = {}, ai = freeAi(), planLimits?: PlanLimitsOf) {
    const ctx = await setup(over, extra ?? ai.aiCredits(), planLimits);
    await ctx.store.setGithub(ctx.user.id, ctx.project.id, { installationId: 42, repo: 'acme/shop' });
    const path = `/api/projects/${ctx.project.id}/ai`;
    const optIn = await ctx.call('PUT', path, { quality: 'fast' });
    const review = async (action = 'opened', body?: string) => {
      const pull_request = body === undefined ? pr().pull_request : { ...pr().pull_request, body };
      const res = await ctx.hook('pull_request', pr({ action, pull_request }));
      await ctx.settle();
      return res.json();
    };
    const use = async (n: number) => {
      for (let i = 0; i < n; i++) assert.ok(await ctx.store.takeAiCredit(ctx.user.id, month(new Date()), 100, day(), 0, 10_000));
    };
    const used = async () => (await (await ctx.call('GET', path)).json()).credits.used;
    /** Neurons counted against today, found by asking what still fits. */
    const spent = async (cap = 8000) => {
      let low = 0;
      while (!(await ctx.store.takeAiCredit('probe', month(new Date()), 1000, day(), cap - low, cap))) low++;
      return low;
    };
    return { ...ctx, ai, path, optIn, review, use, used, spent };
  }

  async function quietly(work: () => Promise<unknown>) {
    const errors = mock.method(console, 'error', () => {});
    try {
      await work();
    } finally {
      errors.mock.restore();
    }
  }

  it('is off unless switched on: no opt in, no credits shown and nothing sent', async () => {
    const { optIn, call, path, review, fake, ai } = await ready({});
    assert.equal(optIn.status, 400);
    const got = await (await call('GET', path)).json();
    assert.equal(got.ai, null);
    assert.ok(!('credits' in got));
    assert.deepEqual(await review(), { ignored: true });
    assert.deepEqual(fake.calls, []);
    assert.equal(ai.calls.length, 0);
  });

  it('puts at most 5 points of a free review on lines, counting those of earlier reviews', async () => {
    const lines = Array.from({ length: 8 }, (_, i) => `const row${i + 1} = ${i + 1};`);
    const diff = `diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -0,0 +1,8 @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
    const reply = `Needs changes\n${lines.map((_, i) => `- x.ts:${i + 1} point ${i + 1}.`).join('\n')}`;
    const earlier = { user: { login: 'versimo[bot]', type: 'Bot' }, path: 'x.ts', line: 1, diff_hunk: `@@ -0,0 +1,8 @@\n+${lines[0]}`, body: 'Wrong' };
    for (const [comments, on] of [[[], [1, 2, 3, 4, 5]], [[earlier], [2, 3, 4, 5]]] as const) {
      const { review, fake } = await ready(undefined, { diff, comments: [...comments] }, freeAi({ reply }));
      await review();
      const { body, comments: posted } = fake.reviews[0]!.body;
      assert.deepEqual(posted.map((c: { line: number }) => c.line), on);
      for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) assert.equal(body.includes(`point ${n}.`), !(on as readonly number[]).includes(n), `point ${n}`);
    }
  });

  it('puts nothing on a line of a long change on free credits', async () => {
    const rows = Array.from({ length: 400 }, (_, i) => `+const row${i + 1} = ${i + 1};`);
    const diff = `diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -0,0 +1,400 @@\n${rows.join('\n')}\n`;
    const { review, fake } = await ready(undefined, { diff }, freeAi({ reply: 'Needs changes\n- x.ts:1 point 1.' }));
    await review();
    assert.equal(fake.reviews.length, 1);
    const { body, comments } = fake.reviews[0]!.body;
    assert.equal(comments, undefined);
    assert.ok(body.startsWith(`${POINTS_TO_CHECK}\n\n- x.ts:1 point 1.`));
  });

  it('stops using a saved opt in once switched off', async () => {
    const { store, user, project, hook, call, path, fake } = await ready({});
    await store.setAi(user.id, project.id, { quality: 'fast', sealedKey: null });
    assert.equal((await (await call('GET', path)).json()).ai, null);
    assert.deepEqual(await (await hook('pull_request', pr())).json(), { ignored: true });
    assert.deepEqual(fake.calls, []);
  });

  it('sends nothing for a project that has not asked for credits', async () => {
    const ai = freeAi();
    const { store, user, project, hook } = await setup({}, ai.aiCredits());
    await store.setGithub(user.id, project.id, { installationId: 42, repo: 'acme/shop' });
    assert.deepEqual(await (await hook('pull_request', pr())).json(), { ignored: true });
    assert.equal(ai.calls.length, 0);
  });

  it('reviews on the free model, never on Anthropic, and counts what it cost', async () => {
    const { optIn, review, fake, ai, used, spent } = await ready();
    assert.deepEqual((await optIn.json()).ai, { quality: 'fast', keyHint: null, ownKey: false });
    assert.deepEqual(await review(), { review: 'queued' });
    assert.equal(ai.calls[0]!.model, '@cf/openai/gpt-oss-120b');
    assert.equal(ai.calls[0]!.input.reasoning_effort, 'low');
    assert.equal(ai.calls[0]!.input.max_completion_tokens, 3000);
    assert.equal(ai.calls[0]!.input.messages[0].content, FREE_SYSTEM);
    assert.equal(fake.messages.length, 0);
    assert.match(fake.reviews[0]!.body.body, /basic quality, on a free credit/);
    assert.equal(await used(), 1);
    // 10,000 input and 1,000 output tokens, rounded up.
    assert.equal(await spent(), 387);
  });

  it('sends the review instructions and the whole diff to the free model, and fits inside the daily cap', async () => {
    const diff = [
      'diff --git a/src/math.ts b/src/math.ts',
      '--- /dev/null',
      '+++ b/src/math.ts',
      '@@ -0,0 +1,2 @@',
      '+export const first = (xs: number[]) => xs[0];',
      '+export const last = (xs: number[]) => xs[xs.length - 1];',
      '',
    ].join('\n');
    const { review, ai } = await ready(undefined, { diff });
    await review();
    assert.equal(ai.calls.length, 1);
    const [system, user] = ai.calls[0]!.input.messages;
    assert.equal(system.role, 'system');
    assert.equal(user.role, 'user');
    for (const expected of [
      /test each problem before you report it/i,
      /data loss/i,
      /rollback to last unsafe/i,
      /drop style/i,
      /"Looks good" or "Needs changes"/,
    ]) {
      assert.match(system.content, expected);
    }
    assert.ok(Buffer.byteLength(system.content) <= 2200);
    assert.ok(user.content.includes(diff));

    const model = workersAi({ run: async () => ({}) });
    const link = { quality: 'fast' as const, free: { ownerId: 'someone', model } };
    const small = { repo: 'acme/shop', title: 'Faster checkout', body: 'Caches the cart', diff };
    assert.ok(reviewFits(link, small));
    assert.ok(reviewUnits(model, small) <= 300);

    const big = {
      repo: 'acme/shop',
      title: 'Big change',
      body: '',
      diff: 'a'.repeat(FREE_MAX_INPUT_BYTES - Buffer.byteLength(system.content) - 100),
    };
    assert.ok(reviewFits(link, big));
    assert.ok(reviewUnits(model, big) <= 8000);
    assert.ok(reviewUnits(model, big) <= FREE_NEURONS_PER_DAY);
  });

  it('gives a long change no verdict on a free credit', async () => {
    const ask = async (reply: string, size: number) => {
      const model = workersAi({ run: async () => ({ choices: [{ message: { content: reply } }] }) });
      const input = { repo: 'acme/shop', title: 'Change', body: '', diff: 'a'.repeat(size) };
      const result = await reviewPullRequest({ quality: 'fast', free: { ownerId: 'someone', model } }, input, fetch);
      return result.kind === 'review' ? result.text : result.kind;
    };
    const long = FREE_VERDICT_MAX_BYTES + 1;
    assert.equal(await ask('Looks good', long - 1), 'Looks good');
    for (const reply of ['Looks good', '**Looks good**', '## Looks good.', '_Looks good_', '`Looks good`', '> Looks good', '"Looks good"', '- Looks good']) assert.equal(await ask(reply, long), NO_POINTS);
    assert.equal(await ask('Looks good\n\nNothing to raise.', long), `${NO_POINTS}\n\nNothing to raise.`);
    const point = '- src/a.ts:1 the rest looks good';
    assert.equal(await ask(`Needs changes\n${point}`, long - 1), `Needs changes\n${point}`);
    for (const first of ['Needs changes\n', '**Needs changes**\n\n', '## Needs changes.\n', 'Needs changes: ', '']) {
      assert.equal(await ask(`${first}${point}`, long), `${POINTS_TO_CHECK}\n\n${point}`);
    }
  });

  it('runs free credits at fast quality only', async () => {
    const { call, path } = await ready();
    assert.equal((await call('PUT', path, { quality: 'best' })).status, 400);
  });

  it('takes no credit for a change that is too big, counted in bytes', async () => {
    for (const [body, sent] of [['漢'.repeat(30_000), 0], ['😀'.repeat(23_000), 0], ['漢'.repeat(29_000), 1]] as const) {
      const { review, ai, used, fake } = await ready();
      await review('opened', body);
      assert.equal(ai.calls.length, sent);
      assert.equal(await used(), sent);
      if (sent) {
        const [system, user] = ai.calls[0]!.input.messages;
        assert.ok(Buffer.byteLength(system.content + user.content) <= 90_000);
      } else assert.match(fake.reviews[0]!.body.body, /too big/);
    }
  });

  it('stops at 100 a month, says so once per pull request and starts again next month', async () => {
    const { review, use, fake, ai, call, path } = await ready();
    await use(99);
    await review();
    await review('reopened');
    await review('synchronize');
    assert.equal(ai.calls.length, 1);
    assert.equal(fake.reviews.length, 2);
    assert.match(fake.reviews[1]!.body.body, /100 free AI credits/);
    assert.deepEqual((await (await call('GET', path)).json()).credits, { monthly: 100, used: 100, left: 0 });

    mock.timers.enable({ apis: ['Date'], now: nextMonth() });
    try {
      await review();
      assert.equal(ai.calls.length, 2);
    } finally {
      mock.timers.reset();
    }
  });

  it("holds the monthly credits to the person's plan: under, at and over", async () => {
    const { review, ai, used, call, path } = await ready(undefined, {}, freeAi(), async () => ({ projects: 1, aiCreditsPerMonth: 2 }));
    const credits = async () => (await (await call('GET', path)).json()).credits;
    await review();
    assert.deepEqual(await credits(), { monthly: 2, used: 1, left: 1 });
    await review('synchronize');
    assert.deepEqual(await credits(), { monthly: 2, used: 2, left: 0 });
    await review('reopened');
    assert.equal(ai.calls.length, 2);
    assert.equal(await used(), 2);
  });

  it('stops at the daily cap and says so', async () => {
    const free = freeAi();
    const { review, fake, ai, used } = await ready(free.aiCredits(300), {}, free);
    await review();
    await review();
    await review('synchronize');
    assert.equal(ai.calls.length, 1);
    assert.equal(fake.reviews.length, 2);
    assert.match(fake.reviews[1]!.body.body, /Today's free AI is used up/);
    assert.equal(await used(), 1);
  });

  it('gives the person their credit back when the call fails, and keeps the neurons', async () => {
    const free = freeAi({ fail: 'error' });
    const { review, used, fake, ai, spent } = await ready(undefined, {}, free);
    await quietly(review);
    assert.equal(ai.calls.length, 1);
    assert.equal(fake.reviews.length, 0);
    assert.equal(await used(), 0);
    assert.ok((await spent()) >= 250);
  });

  it('stops a slow call, keeps the credit used and says so', async () => {
    const free = freeAi({ fail: 'hang' });
    const { review, used, fake } = await ready(free.aiCredits(8000, 5), {}, free);
    await review();
    assert.match(fake.reviews[0]!.body.body, /took too long/);
    assert.equal(await used(), 1);
  });

  it('tells the person a patch draft took too long, keeps the credit used and opens nothing', async () => {
    const free = freeAi({ fail: 'hang' });
    const { call, project, fake, used, settle } = await ready(free.aiCredits(8000, 5), {}, free);
    await call('POST', `/api/projects/${project.id}/modules`, { module: 'billing', last: '2.4.0', current: '2.5.0' });
    await call('POST', `/api/projects/${project.id}/modules/billing/rollback`, {});
    await settle();
    const before = await used();
    const res = await call('POST', `/api/projects/${project.id}/modules/billing/ai-patch`, {});
    assert.deepEqual((await res.json()).patch, { kind: 'none', reason: TOO_SLOW });
    assert.equal(fake.git.filter((g) => g.path.endsWith('/pulls')).length, 0);
    assert.equal(await used(), before + 1);
  });

  it('answers 502 and returns the credit when the free model fails during a hand patch draft', async () => {
    const free = freeAi({ fail: 'error' });
    const { call, project, used, settle } = await ready(undefined, {}, free);
    await call('POST', `/api/projects/${project.id}/modules`, { module: 'billing', last: '2.4.0', current: '2.5.0' });
    await quietly(async () => {
      await call('POST', `/api/projects/${project.id}/modules/billing/rollback`, {});
      await settle();
    });
    const before = await used();
    const res = await call('POST', `/api/projects/${project.id}/modules/billing/ai-patch`, {});
    assert.equal(res.status, 502);
    assert.equal(await used(), before);
  });

  it('drafts a patch on the free model and drops an answer that was cut off', async () => {
    const reply = '```json\n' + JSON.stringify({ summary: 'Guard', files: [{ path: 'src/billing.ts', content: 'x\n' }] }) + '\n```';
    for (const [finish, pulls] of [['stop', 1], ['length', 0]] as const) {
      const free = freeAi({ reply, finish });
      const { call, project, fake, settle, ai } = await ready(undefined, {}, free);
      await call('POST', `/api/projects/${project.id}/modules`, { module: 'billing', last: '2.4.0', current: '2.5.0' });
      await call('POST', `/api/projects/${project.id}/modules/billing/rollback`, {});
      await settle();
      assert.equal(ai.calls.length, 1);
      assert.equal(fake.git.filter((g) => g.path.endsWith('/pulls')).length, pulls);
    }
  });

  it('drafts patches on their own free model when there is one', async () => {
    const free = freeAi({ reply: '{}' });
    const patch = freeAi({ reply: JSON.stringify({ summary: 'Guard', files: [{ path: 'src/billing.ts', content: 'x\n' }] }) });
    const config = { aiCredits: { ...free.aiCredits().aiCredits, patchModel: workersAi(patch.binding, undefined, PATCH_MODEL) } };
    const { call, project, fake, settle, review } = await ready(config, {}, free);
    await call('POST', `/api/projects/${project.id}/modules`, { module: 'billing', last: '2.4.0', current: '2.5.0' });
    await call('POST', `/api/projects/${project.id}/modules/billing/rollback`, {});
    await settle();
    assert.equal(free.calls.length, 0);
    assert.equal(patch.calls[0]!.model, '@cf/zai-org/glm-4.7-flash');
    assert.equal(patch.calls[0]!.input.max_completion_tokens, 8000);
    assert.equal(patch.calls[0]!.input.reasoning_effort, undefined);
    assert.deepEqual(patch.calls[0]!.input.chat_template_kwargs, { enable_thinking: false });
    assert.equal(fake.git.filter((g) => g.path.endsWith('/pulls')).length, 1);
    await review();
    assert.equal(patch.calls.length, 1);
    assert.equal(free.calls[0]!.model, '@cf/openai/gpt-oss-120b');
  });

  it('reads an answer in the responses shape, without the thinking', async () => {
    const output = [
      { type: 'reasoning', content: [{ text: 'hm' }] },
      { type: 'message', content: [{ text: 'Looks good' }] },
    ];
    const ask = (status: string, out: unknown[] = output) =>
      workersAi({ run: async () => ({ output: out, status, usage: { input_tokens: 5, output_tokens: 2 } }) }).run({ system: 's', prompt: 'p', maxTokens: 9 });
    assert.deepEqual(await ask('completed'), { text: 'Looks good', cutOff: false, inputTokens: 5, outputTokens: 2 });
    assert.equal((await ask('incomplete')).cutOff, true);
    for (const status of ['completed', 'incomplete']) await assert.rejects(ask(status, output.slice(0, 1)), /no answer/);
  });

  it('stops a backup call whose answer starts and then stalls', async () => {
    const stalled: typeof fetch = async (_url, init) => {
      const body = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason));
        },
      });
      return new Response(body, { status: 200 });
    };
    const started = Date.now();
    // The abort timer does not keep the process alive on its own.
    const alive = setTimeout(() => {}, 5000);
    try {
      await assert.rejects(openRouter('or-key', stalled).run({ system: 's', prompt: 'p', maxTokens: 10, timeoutMs: 20 }));
    } finally {
      clearTimeout(alive);
    }
    assert.ok(Date.now() - started < 2000);
  });

  it('counts the note and file paths of a patch towards the limit', () => {
    const free = { quality: 'fast' as const, free: { ownerId: 'someone', model: workersAi({ run: async () => ({}) }) } };
    const input = { repo: 'acme/shop', module: 'billing', failed: '2.5.0', good: '2.4.0', note: 'n', diff: 'd', files: [{ path: 'a.ts', content: 'c' }] };
    assert.ok(patchFits(free, input));
    assert.ok(!patchFits(free, { ...input, note: '漢'.repeat(30_000) }));
    assert.ok(!patchFits(free, { ...input, files: [{ path: '漢'.repeat(30_000), content: 'c' }] }));
  });

  /** The free model with OpenRouter behind it. `status` is what OpenRouter answers. */
  function backedUp(cap: number, over: Parameters<typeof freeAi>[0] = {}, status = 200, timeoutMs?: number) {
    const free = freeAi(over);
    const sent: { url: string; init: RequestInit }[] = [];
    const doFetch = (async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return Response.json({ choices: [{ message: { content: 'From the backup' }, finish_reason: 'stop' }] }, { status });
    }) as typeof fetch;
    const config = { aiCredits: { ...free.aiCredits(cap, timeoutMs).aiCredits, backup: openRouter('or-key', doFetch) } };
    return { free, sent, config };
  }

  it('uses the backup once the daily cap is reached, on free endpoints that keep nothing', async () => {
    const { free, sent, config } = backedUp(1);
    const { review, fake, ai, used } = await ready(config, {}, free);
    await review();
    assert.equal(ai.calls.length, 0);
    assert.equal(sent[0]!.url, 'https://openrouter.ai/api/v1/chat/completions');
    const body = JSON.parse(String(sent[0]!.init.body));
    assert.equal(body.model, 'openrouter/free');
    assert.deepEqual(body.provider, { zdr: true, data_collection: 'deny', max_price: { prompt: 0, completion: 0, request: 0 } });
    assert.match(fake.reviews[0]!.body.body, /From the backup/);
    assert.equal(await used(), 1);
  });

  it('uses the backup when Cloudflare fails, and keeps the neurons', async () => {
    const { free, sent, config } = backedUp(8000, { fail: 'error' });
    const { review, fake, used, spent } = await ready(config, {}, free);
    await quietly(review);
    assert.equal(sent.length, 1);
    assert.match(fake.reviews[0]!.body.body, /From the backup/);
    assert.equal(await used(), 1);
    assert.ok((await spent()) >= 250);
  });

  it('gives the credit back and says to try later when the backup fails too', async () => {
    const { free, config } = backedUp(1, {}, 404);
    const { review, fake, used } = await ready(config, {}, free);
    await quietly(async () => {
      await review();
      await review('synchronize');
    });
    assert.equal(fake.reviews.length, 1);
    assert.match(fake.reviews[0]!.body.body, /not available just now/);
    assert.equal(await used(), 0);
  });

  it('does not use the backup once the 100 are used up', async () => {
    const { free, sent, config } = backedUp(8000);
    const { review, use, fake } = await ready(config, {}, free);
    await use(100);
    await review();
    assert.equal(sent.length, 0);
    assert.match(fake.reviews[0]!.body.body, /100 free AI credits/);
  });

  it('takes no credit for an empty or unknown answer, and tries the backup', async () => {
    for (const raw of [null, { other: 'text' }, { choices: [{ message: { content: ' ' }, finish_reason: 'stop' }] }]) {
      const alone = freeAi({ raw });
      const one = await ready(undefined, {}, alone);
      await quietly(one.review);
      assert.equal(one.fake.reviews.length, 0);
      assert.equal(await one.used(), 0);

      const { free, config } = backedUp(8000, { raw });
      const two = await ready(config, {}, free);
      await quietly(two.review);
      assert.match(two.fake.reviews[0]!.body.body, /From the backup/);
      assert.equal(await two.used(), 1);
    }
  });

  it('keeps a cut off answer', async () => {
    const free = freeAi({ finish: 'length' });
    const { review, fake, used } = await ready(undefined, {}, free);
    await review();
    assert.match(fake.reviews[0]!.body.body, /Looks good/);
    assert.equal(await used(), 1);
  });

  it('counts reading the diff against the time limit', async () => {
    const free = freeAi();
    const { review, ai, used, fake } = await ready(undefined, {}, free);
    const real = Date.now;
    let late = 0;
    // The clock jumps once the diff has been read.
    const clock = mock.method(Date, 'now', () => real() + late);
    const diff = fake.diff;
    Object.defineProperty(fake, 'diff', { get: () => ((late = 21_000), diff) });
    try {
      await review();
    } finally {
      clock.mock.restore();
    }
    assert.equal(ai.calls.length, 0);
    assert.equal(await used(), 0);
    assert.match(fake.reviews[0]!.body.body, /not available just now/);
  });

  it('stops the model when what is left of the job runs out', async () => {
    const model = workersAi({ run: () => new Promise(() => {}) });
    await assert.rejects(model.run({ system: 's', prompt: 'p', maxTokens: 1, timeoutMs: 5 }), { name: 'FreeTimeout' });
  });

  it('checks the real model over the REST API with planted bug cases and a clean file', async () => {
    assert.deepEqual(
      REVIEW_CASES.map((c) => [c.name, c.expect, c.findings.length]),
      [
        ['empty list', 'Needs changes', 1],
        ['two bugs', 'Needs changes', 2],
        ['clean file', 'Looks good', 0],
        ['repository guide', 'Needs changes', 1],
      ],
    );
    assert.equal(MAX_RUN_NEURONS, 1186);
    const urls: string[] = [];
    const bodies: any[] = [];
    const replies = [
      'Needs changes\n- src/average.ts:5 divides by zero on an empty list, returning NaN',
      'Needs changes\n- src/reports.ts:4 slicePage should use (page - 1) * pageSize\n- src/reports.ts:14 doneRatio divides by zero on an empty list and returns NaN',
      'Looks good',
      'Needs changes\n- src/voucher.ts:3 calls Date.now(). AGENTS.md says to read the time with clock.now()',
    ];
    const doFetch = (async (to: string, init?: RequestInit) => {
      urls.push(to);
      bodies.push(JSON.parse(String(init?.body)));
      const content = replies[urls.length - 1]!;
      return Response.json({ result: { choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 400, completion_tokens: 50 } } });
    }) as typeof fetch;
    const report = await check(restBinding('acct', 'token', doFetch));
    assert.equal(urls.length, 4);
    assert.match(bodies[3].messages[1].content, /=== AGENTS\.md ===[\s\S]*clock\.now/);
    for (const url of urls) assert.equal(url, 'https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/openai/gpt-oss-120b');
    for (const body of bodies) assert.equal(body.messages[0].content, FREE_SYSTEM);
    assert.match(report, /\[ok\] empty list/);
    assert.match(report, /\[ok\] two bugs/);
    assert.match(report, /\[ok\] clean file/);
    assert.match(report, /\[ok\] repository guide/);
    assert.match(report, /4 calls, 1600 tokens in, 200 out/);

    const respond = (answers: readonly string[]) => {
      let i = 0;
      return (async () =>
        Response.json({
          result: { choices: [{ message: { content: answers[i++]! }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } },
        })) as typeof fetch;
    };

    await assert.rejects(
      check(restBinding('acct', 'token', respond(['Needs changes\n- test/average.test.ts:5 add a test', replies[1]!, 'Looks good', replies[3]!]))),
      /empty list.*empty list division/,
    );
    await assert.rejects(
      check(
        restBinding(
          'acct',
          'token',
          respond([
            replies[0]!,
            'Needs changes\n- src/reports.ts:4 slicePage should use (page - 1) * pageSize so page 1 does not return an empty list',
            'Looks good',
            replies[3]!,
          ]),
        ),
      ),
      /two bugs.*doneRatio empty list division/,
    );
    await assert.rejects(
      check(
        restBinding(
          'acct',
          'token',
          respond([replies[0]!, 'Needs changes\n- src/reports.ts:14 doneRatio divides by zero on an empty list and returns NaN', 'Looks good', replies[3]!]),
        ),
      ),
      /two bugs.*slicePage offset/,
    );
    await assert.rejects(check(restBinding('acct', 'token', respond([replies[0]!, replies[1]!, 'Needs changes\n- nit', replies[3]!]))), /clean file/);
    await assert.rejects(
      check(restBinding('acct', 'token', respond([replies[0]!, replies[1]!, 'Looks good', 'Needs changes\n- src/voucher.ts:3 add a test']))),
      /repository guide.*clock rule/,
    );

    const refused = (async () => new Response('{}', { status: 403 })) as typeof fetch;
    await assert.rejects(check(restBinding('acct', 'token', refused)), /403/);
  });

  it('reads a verdict with formatting or a reason after it', () => {
    for (const text of ['Looks good', '**Looks good**', 'Looks good.', '## Looks good\n\nNothing to raise.']) assert.equal(verdictOf(text), 'Looks good');
    for (const text of ['**Needs changes** - one bug found\n- a', 'needs changes:\n- a']) assert.equal(verdictOf(text), 'Needs changes');
    for (const text of ['', 'I think it looks good', 'Looks goodish']) assert.equal(verdictOf(text), '');
  });

  it('wants the bug and its place in the same point of a review', () => {
    const finding = (name: string, index = 0) => REVIEW_CASES.find((c) => c.name === name)!.findings[index]!;
    const average = finding('empty list');
    for (const review of [
      '- src/average.ts:5 divides by zero on an empty list',
      '- average divides by zero on an empty list',
      '1. **src/average.ts:4**\n   * **Input:** an empty list\n   * **Fix:** return 0',
      '  - src/average.ts:5 divides by zero on an empty list\n  - test/average.test.ts:5 add a test',
      '  - src/average.ts:4\n    * **Input:** an empty list',
      '**src/average.ts, line 4**\nThe result is NaN.',
      'Bug 1: src/average.ts, line 4\n\nThe result is NaN.',
    ]) assert.ok(namesFinding(`Needs changes\n\n${review}`, average), review);
    for (const review of [
      '- src/average.ts:5 the division needs a guard\n- test/average.test.ts:5 add a test for the empty list',
      '  - src/average.ts:5 the division needs a guard\n  - test/average.test.ts:5 add a test for the empty list',
      '- test/average.test.ts:5 average([]) has no test for the empty list',
      '- divides by zero on an empty list',
      '- test/average.test.ts:5 add an empty list test for src/average.ts.',
      '- test/reports.test.ts:14 add a NaN assertion for src/reports.ts:4.',
      '  src/average.ts:5 the division needs a guard\n  test/average.test.ts:5 add a test for the empty list',
    ]) assert.ok(!namesFinding(`Needs changes\n${review}`, average), review);

    const [offset, ratio] = [finding('two bugs', 0), finding('two bugs', 1)];
    const both = 'Needs changes\n- src/reports.ts:4 uses page * pageSize\n- line 14 in src/reports.ts returns NaN on an empty list';
    assert.ok(namesFinding(both, offset) && namesFinding(both, ratio));
    const wrong = 'Needs changes\n- src/reports.ts:4 slicePage divides by zero because it uses page * pageSize';
    assert.ok(namesFinding(wrong, offset) && !namesFinding(wrong, ratio));
    // A test-only suggestion that mentions the source file, or borrows its line number, earns no credit.
    assert.ok(!namesFinding('Needs changes\n- test/reports.test.ts:14 add a NaN assertion for src/reports.ts:4 on an empty list', ratio));
    assert.ok(!namesFinding('Needs changes\n- test/reports.test.ts:14 add a NaN assertion for src/reports.ts on an empty list', ratio));
    const oneLine = 'Needs changes\n- src/reports.ts:4 has an off-by-one offset. src/reports.ts:14 divides by zero on an empty list.';
    assert.ok(namesFinding(oneLine, offset) && namesFinding(oneLine, ratio));
    // Deeper bullets are detail of the file line above them. Bullets at its indent are not.
    assert.ok(namesFinding('Needs changes\nsrc/average.ts:5\n  - An empty list returns NaN.', average));
    assert.ok(!namesFinding('Needs changes\nsrc/average.ts:5\n- An empty list returns NaN.', average));
    // A linked file starts a point too.
    const [source, tests] = ['[src/average.ts:5](https://x) needs a guard', '[test/average.test.ts:5](https://x) has no empty list case'];
    for (const review of [`${source}\n${tests}`, `${tests}\n${source}`]) assert.ok(!namesFinding(`Needs changes\n${review}`, average), review);
    assert.ok(namesFinding('Needs changes\n[test/average.test.ts:5](https://x) needs a case\n[src/average.ts:5](https://x) returns NaN', average));
    // The guide's own file is named in the text of the point and does not start a new one.
    assert.ok(namesFinding('Needs changes\n\n**src/voucher.ts:2** Time.\n\nThe guide says to use `clock.now()` from `src/clock.ts`.', finding('repository guide')));
  });

  it('finds the line however the review writes it, and takes no line from elsewhere', () => {
    const ratio = REVIEW_CASES.find((c) => c.name === 'two bugs')!.findings[1]!;
    const bug = 'returns NaN on an empty list';
    const counts = [
      'src/reports.ts:14',
      'src/reports.ts: 14',
      '`src/reports.ts:14`',
      '**src/reports.ts:14**',
      '**src/reports.ts**: 14',
      '**src/reports.ts:** line 14',
      'src/reports.ts:8-15',
      'src/reports.ts:14:10',
      'src/reports.ts#L14',
      'src/reports.ts L14',
      'src/reports.ts (14)',
      'src/reports.ts (L14)',
      'src/reports.ts (line 14)',
      '**src/reports.ts** (line 14)',
      '`src/reports.ts` (around line 14)',
      'src/reports.ts line 14',
      'src/reports.ts, line 14',
      'src/reports.ts - line 14',
      'src/reports.ts at line 14',
      'src/reports.ts, on line 14',
      'src/reports.ts lines 12 to 14',
      'reports.ts:14',
      '[src/reports.ts:14](https://x/y)',
      '[src/reports.ts](https://x/y) line 14',
      '[`src/reports.ts`](https://x/y#L14):14',
      'File: src/reports.ts, Line 14',
      'line 14 in src/reports.ts',
      'line 14 of `src/reports.ts`',
      'lines 12-14 in src/reports.ts',
      'Line 14 (`src/reports.ts`)',
      '**Line 14** (src/reports.ts)',
      'Line 14, src/reports.ts',
      'Line 14: src/reports.ts',
      'src/reports.ts:4 is fine but src/reports.ts:14',
      'src/reports.ts',
    ];
    for (const place of counts) {
      // With no line at all, only the function's name can give the place.
      const point = place === 'src/reports.ts' ? `${place} doneRatio ${bug}` : `${place} ${bug}`;
      for (const text of [point, `- ${point}`, `1. ${point}`]) assert.ok(namesFinding(`Needs changes\n${text}`, ratio), text);
    }
    const misses = [
      'src/reports.ts',
      'src/reports.ts:4',
      'src/reports.ts:140',
      'src/reports.ts (line 4)',
      'src/reports.ts at line 4',
      'Line 4 (`src/reports.ts`)',
      'src/reports.ts (10 tests)',
      'src/reports.ts: 10 problems, one',
      'src/reports.ts has 14 lines and',
      'src/other.ts:14',
      'src/other.ts, line 14 (src/reports.ts)',
      'src/other.ts:14 calls src/reports.ts and',
      'my-reports.ts:14',
      'line 14',
      'test/reports.test.ts:14',
      'test/reports.test.ts (line 14)',
      'line 14 in test/reports.test.ts',
      'test/reports.test.ts:14 for src/reports.ts',
      'test/reports.test.ts:14 for src/reports.ts:14',
      'test/reports.test.ts, line 14 (`src/reports.ts`)',
    ];
    for (const place of misses) {
      for (const text of [`${place} ${bug}`, `- ${place} ${bug}`]) assert.ok(!namesFinding(`Needs changes\n${text}`, ratio), text);
    }
    // Each place opens its own point, so a bug is never matched with the line of its neighbour.
    for (const [good, bad] of [['src/reports.ts (line 14)', 'src/reports.ts (line 4)'], ['Line 14 (`src/reports.ts`)', 'Line 4 (`src/reports.ts`)']]) {
      assert.ok(namesFinding(`Needs changes\n${bad} is wrong\n${good} ${bug}`, ratio));
      assert.ok(!namesFinding(`Needs changes\n${good} is wrong\n${bad} ${bug}`, ratio));
    }
    // Range-led lines open their own points too, so a location cannot borrow the bug from its neighbour.
    const rangePoints = [
      ['Lines 8-15 in src/reports.ts', 'Lines 2-4 in src/reports.ts'],
      ['Line 8-15 in src/reports.ts', 'Line 2-4 in src/reports.ts'],
      ['lines 8 to 15 of src/reports.ts', 'lines 2 to 4 of src/reports.ts'],
      ['Lines 8–15 (`src/reports.ts`)', 'Lines 2–4 (`src/reports.ts`)'],
      ['Lines 8 and 15, src/reports.ts', 'Lines 2 and 4, src/reports.ts'],
      ['**Lines 8-15 in `src/reports.ts`**', '**Lines 2-4 in `src/reports.ts`**'],
    ];
    for (const [place, other] of rangePoints) {
      assert.ok(namesFinding(`Needs changes\n${place}: ${bug}`, ratio), place);
      const where = `${place}: doneRatio is here`;
      const bugThere = `${other}: ${bug}`;
      for (const review of [`${where}\n${bugThere}`, `${bugThere}\n${where}`]) {
        assert.ok(!namesFinding(`Needs changes\n${review}`, ratio), review);
      }
    }
  });

  it('prefers the saved own key and takes no credit', async () => {
    const { call, path, review, fake, ai, used } = await ready();
    await call('PUT', path, { quality: 'balanced', apiKey: GOOD_KEY });
    await review();
    assert.equal(fake.messages[0].body.model, 'claude-sonnet-5-5');
    assert.equal(ai.calls.length, 0);
    assert.equal(await used(), 0);
  });
});
