import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';

import { createApp, type Config } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';
import { sign } from '../src/session.js';

const ORIGIN = 'https://versimo.test';
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

const base: Config = {
  issuer: 'https://accounts.example/api/auth',
  clientId: 'versimo',
  clientSecret: 'client-secret',
  sessionSecret: 'a-session-secret-that-is-long-enough-1234',
  appOrigin: ORIGIN,
};

const config: Config = {
  ...base,
  github: {
    appId: '123',
    slug: 'versimo',
    privateKey,
    webhookSecret: 'hook-secret',
    clientId: 'gh-client',
    clientSecret: 'gh-secret',
  },
};

interface GitHubState {
  /** Installations each user code can see. */
  userInstalls: Record<string, number[]>;
  repos: Record<number, string[]>;
  /** Repositories the person sees, when fewer than the installation. False means read only. */
  userRepos: Record<number, Record<string, boolean>>;
  tags: Record<string, string[]>;
  /** Installations GitHub has suspended. */
  suspended: number[];
  /** Installations whose repositories GitHub does not list. */
  broken: number[];
  /** Status code or error for listing repositories on an installation. */
  repoFailure: Record<number, number | Error>;
  /** Status code or error for listing tags on a repository. */
  tagFailure: Record<string, number | Error>;
  calls: string[];
  /** GitHub ids of the repositories it answers for. */
  ids: Record<string, number>;
}

function fakeGitHub(state: Partial<GitHubState> = {}) {
  const s: GitHubState = {
    userInstalls: { 'good-code': [42] },
    repos: { 42: ['acme/shop'] },
    tags: { 'acme/shop': ['billing/v2.4.0', 'billing/v2.3.1', 'search/v1.0.0-rc.1', 'v9.9.9'] },
    userRepos: {},
    suspended: [],
    broken: [],
    repoFailure: {},
    tagFailure: {},
    calls: [],
    ids: {},
    ...state,
  };
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    s.calls.push(`${method} ${url.pathname}`);
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    if (url.href === 'https://github.com/login/oauth/access_token') {
      const { code, client_secret } = JSON.parse(String(init?.body));
      if (client_secret !== 'gh-secret' || !s.userInstalls[code]) return Response.json({ error: 'bad_verification_code' });
      return Response.json({ access_token: `user-${code}` });
    }
    if (url.pathname === '/user/installations') {
      const code = auth.replace('Bearer user-', '');
      return Response.json({ installations: (s.userInstalls[code] ?? []).map((id) => ({ id, account: { login: `acct-${id}` }, suspended_at: s.suspended.includes(id) ? '2026-12-01T00:00:00Z' : null })) });
    }
    const tokenMatch = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
    if (tokenMatch && method === 'POST') {
      assert.match(auth, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
      return Response.json({ token: `inst-${tokenMatch[1]}`, expires_at: '2026-11-26T00:00:00Z' }, { status: 201 });
    }
    const listMatch = /^\/user\/installations\/(\d+)\/repositories$/.exec(url.pathname);
    if (listMatch) {
      const id = Number(listMatch[1]);
      const fail = s.repoFailure[id];
      if (fail instanceof Error) throw fail;
      if (typeof fail === 'number') return new Response('{}', { status: fail });
      const code = auth.replace('Bearer user-', '');
      if (!s.userInstalls[code]?.includes(id)) return new Response('{}', { status: 403 });
      if (s.broken.includes(id)) return new Response('{}', { status: 502 });
      const seen = s.userRepos[id] ?? Object.fromEntries((s.repos[id] ?? []).map((name) => [name, true]));
      return Response.json({ repositories: Object.entries(seen).map(([full_name, push]) => ({ full_name, permissions: { pull: true, push } })) });
    }
    const id = s.ids[url.pathname.replace('/repos/', '')];
    if (id) return Response.json({ id, private: false });
    const tagMatch = /^\/repos\/([^/]+)\/([^/]+)\/tags$/.exec(url.pathname);
    if (tagMatch) {
      const repo = `${tagMatch[1]}/${tagMatch[2]}`;
      const fail = s.tagFailure[repo];
      if (fail instanceof Error) throw fail;
      if (typeof fail === 'number') return new Response('{}', { status: fail });
      const names = s.tags[repo] ?? [];
      return Response.json(url.searchParams.get('page') === '1' ? names.map((name) => ({ name })) : []);
    }
    return new Response('{"message":"Not Found"}', { status: 404 });
  }) as typeof fetch;
  return { fetch: f, state: s };
}

async function setup(cfg: Config = config, gh = fakeGitHub()) {
  const store = new MemoryStore();
  const user = await store.upsertUser({ issuer: base.issuer, subject: 'catalin', email: 'c@example.com', name: 'Catalin' });
  const project = await store.createProject(user.id, 'Shop');
  const token = await sign({ uid: user.id, name: 'Catalin', email: 'c@example.com' }, base.sessionSecret, 3600);
  const app = createApp({ store, config: cfg, fetch: gh.fetch });
  const session = `versimo_session=${token}`;
  const call = (method: string, path: string, body?: unknown, person = '') =>
    app(
      new Request(ORIGIN + path, {
        method,
        headers: { cookie: person ? `${session}; ${person}` : session, origin: ORIGIN, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  return { store, user, project, app, session, call, gh };
}

async function installState(app: ReturnType<typeof createApp>, session: string, projectId: string) {
  const res = await app(new Request(`${ORIGIN}/api/projects/${projectId}/github/install`, { headers: { cookie: session } }));
  assert.equal(res.status, 302);
  const target = new URL(res.headers.get('location')!);
  assert.equal(target.origin + target.pathname, 'https://github.com/apps/versimo/installations/new');
  return target.searchParams.get('state')!;
}

async function connectState(app: ReturnType<typeof createApp>, session: string, projectId: string, query = '') {
  const res = await app(new Request(`${ORIGIN}/api/projects/${projectId}/github/connect${query}`, { headers: { cookie: session } }));
  assert.equal(res.status, 302);
  const target = new URL(res.headers.get('location')!);
  assert.equal(target.origin + target.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(target.searchParams.get('client_id'), 'gh-client');
  return target.searchParams.get('state')!;
}

/** The sealed GitHub token cookie the callback set. */
function personCookie(res: Response): string {
  const set = res.headers.getSetCookie().find((c) => c.startsWith('versimo_github='));
  assert.ok(set);
  assert.match(set, /HttpOnly; Secure; SameSite=Lax/);
  assert.doesNotMatch(set, /good-code/);
  return set.split(';')[0]!;
}

function callback(app: ReturnType<typeof createApp>, session: string, params: Record<string, string>) {
  return app(new Request(`${ORIGIN}/app/github/callback?${new URLSearchParams(params)}`, { headers: { cookie: session } }));
}

function hook(app: ReturnType<typeof createApp>, event: string, payload: unknown, secret = 'hook-secret') {
  const body = JSON.stringify(payload);
  return app(
    new Request(`${ORIGIN}/api/github/webhook`, {
      method: 'POST',
      headers: {
        'x-github-event': event,
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      },
      body,
    }),
  );
}

describe('connect a repo', () => {
  it('installs, checks the installer, connects the only repo and imports modules from tags', async () => {
    const { app, session, project, call } = await setup();
    const state = await installState(app, session, project.id);
    const res = await callback(app, session, { code: 'good-code', installation_id: '42', setup_action: 'install', state });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `/app?project=${project.id}&github=connected`);

    const path = `/api/projects/${project.id}/github`;
    const got = await (await call('GET', path, undefined, personCookie(res))).json();
    assert.deepEqual(got, { github: { installationId: 42, repo: 'acme/shop' }, repos: ['acme/shop'], listed: true });
    const later = await (await call('GET', path)).json();
    assert.deepEqual(later, { github: { installationId: 42, repo: 'acme/shop' }, repos: [], listed: false });
    const { modules } = await (await call('GET', `/api/projects/${project.id}`)).json();
    // search only has a release candidate, so it waits for a stable tag.
    assert.deepEqual(modules.map((m: any) => [m.module, m.last, m.current, m.next]), [['billing', '2.3.1', '2.4.0', null]]);
    const { history } = await (await call('GET', `/api/projects/${project.id}/history`)).json();
    assert.deepEqual(history.map((h: any) => [h.action, h.to, h.by]), [['create', '2.4.0', 'Catalin']]);
  });

  it('refuses an installation id the person cannot see', async () => {
    const { app, session, project, store, user } = await setup();
    const state = await installState(app, session, project.id);
    const res = await callback(app, session, { code: 'good-code', installation_id: '777', state });
    assert.equal(res.headers.get('location'), `/app?project=${project.id}&github=denied`);
    assert.equal(await store.getGithub(user.id, project.id), null);
  });

  it('refuses a state from another person or no state at all', async () => {
    const { app, session, project, store, user } = await setup();
    const stranger = await store.upsertUser({ issuer: base.issuer, subject: 'other', email: null, name: 'Other' });
    const otherUser = await sign({ uid: stranger.id, project: project.id }, base.sessionSecret, 600, { purpose: 'github-state' });
    const plain = await sign({ uid: 'someone-else', project: project.id }, base.sessionSecret, 600);
    for (const state of [otherUser, plain, 'nope', '']) {
      const res = await callback(app, session, { code: 'good-code', installation_id: '42', state });
      assert.equal(res.headers.get('location'), '/app?github=expired');
    }
    assert.equal(await store.getGithub(user.id, project.id), null);
  });

  it('refuses a GitHub state as a session or sign in cookie, and refuses other tokens as state', async () => {
    const { app, session, project, store, user } = await setup();
    const installed = await installState(app, session, project.id);
    const connected = await connectState(app, session, project.id);
    for (const state of [installed, connected]) {
      const me = await app(new Request(`${ORIGIN}/api/me`, { headers: { cookie: `versimo_session=${state}` } }));
      assert.deepEqual(await me.json(), { user: null });
      const projects = await app(new Request(`${ORIGIN}/api/projects`, { headers: { cookie: `versimo_session=${state}` } }));
      assert.equal(projects.status, 401);
      const signInRes = await app(
        new Request(`${ORIGIN}/app/callback?code=good-code&state=s`, { headers: { cookie: `versimo_signin=${state}` } }),
      );
      assert.equal(signInRes.headers.get('location'), '/app?signin=expired');
    }

    const sessionToken = session.slice('versimo_session='.length);
    const signInToken = await sign({ state: 's', nonce: 'n', verifier: 'v', back: '/app' }, base.sessionSecret, 600, { purpose: 'signin' });
    const plainState = await sign({ uid: user.id, project: project.id }, base.sessionSecret, 600);
    for (const state of [sessionToken, signInToken, plainState]) {
      const res = await callback(app, session, { code: 'good-code', installation_id: '42', state });
      assert.equal(res.headers.get('location'), '/app?github=expired');
      const req = await callback(app, session, { setup_action: 'request', state });
      assert.equal(req.headers.get('location'), '/app?github=requested');
    }
    assert.equal(await store.getGithub(user.id, project.id), null);
  });

  it('refuses a GitHub state whose project or uid is missing', async () => {
    const { app, session, project, store, user } = await setup();
    const opts = { purpose: 'github-state' };
    const missingProject = await sign({ uid: user.id }, base.sessionSecret, 600, opts);
    const emptyProject = await sign({ uid: user.id, project: '' }, base.sessionSecret, 600, opts);
    const badProject = await sign({ uid: user.id, project: 'not-a-uuid' }, base.sessionSecret, 600, opts);
    const missingUid = await sign({ project: project.id }, base.sessionSecret, 600, opts);
    const emptyUid = await sign({ uid: '', project: project.id }, base.sessionSecret, 600, opts);
    for (const state of [missingProject, emptyProject, badProject, missingUid, emptyUid]) {
      const res = await callback(app, session, { code: 'good-code', installation_id: '42', state });
      assert.equal(res.headers.get('location'), '/app?github=expired');
      const req = await callback(app, session, { setup_action: 'request', state });
      assert.equal(req.headers.get('location'), '/app?github=requested');
    }
    assert.equal(await store.getGithub(user.id, project.id), null);
  });

  it('reports a cancelled install', async () => {
    const { app, session, project } = await setup();
    const state = await installState(app, session, project.id);
    const res = await callback(app, session, { state });
    assert.equal(res.headers.get('location'), `/app?project=${project.id}&github=cancelled`);
  });

  it('asks the person to choose when the installation sees several repos, and only allows those', async () => {
    const gh = fakeGitHub({ repos: { 42: ['acme/blog', 'acme/shop'] } });
    const { app, session, project, call } = await setup(config, gh);
    const state = await installState(app, session, project.id);
    const res = await callback(app, session, { code: 'good-code', installation_id: '42', state });
    assert.equal(res.headers.get('location'), `/app?project=${project.id}&github=choose`);
    const person = personCookie(res);
    const got = await (await call('GET', `/api/projects/${project.id}/github`, undefined, person)).json();
    assert.deepEqual(got, { github: { installationId: 42, repo: null }, repos: ['acme/blog', 'acme/shop'], listed: true });
    assert.equal((await call('PUT', `/api/projects/${project.id}/github`, { repo: 'acme/shop' })).status, 409);

    assert.equal((await call('PUT', `/api/projects/${project.id}/github`, { repo: 'other/secret' }, person)).status, 400);
    assert.equal((await call('PUT', `/api/projects/${project.id}/github`, { repo: 'not a repo' }, person)).status, 400);
    for (const repo of ['../shop', './shop', 'acme/..', 'acme/.']) {
      assert.equal((await call('PUT', `/api/projects/${project.id}/github`, { repo }, person)).status, 400, repo);
    }
    const put = await call('PUT', `/api/projects/${project.id}/github`, { repo: 'ACME/shop' }, person);
    assert.equal(put.status, 200);
    assert.deepEqual(await put.json(), { github: { installationId: 42, repo: 'acme/shop' }, imported: ['billing'] });
  });

  it('ties lessons typed in earlier to the first repository, and links none while GitHub does not say which it is', async () => {
    const gh = fakeGitHub();
    const { app, session, project, store, user } = await setup(config, gh);
    await store.addLesson(user.id, project.id, { kind: 'fact', text: 'Money is in pence.', path: null }, null, null);
    const link = async (result = 'connected') => {
      const res = await callback(app, session, { code: 'good-code', state: await connectState(app, session, project.id) });
      assert.equal(res.headers.get('location'), `/app?project=${project.id}&github=${result}`);
      return (await store.listLessons(user.id, project.id))[0]!.repo;
    };
    assert.equal(await link('failed'), null);
    assert.equal(await store.getGithub(user.id, project.id), null);
    gh.state.ids['acme/shop'] = 77;
    assert.deepEqual(await link(), { id: 77, private: true });
    gh.state.ids['acme/shop'] = 88;
    assert.deepEqual(await link(), { id: 77, private: true });
  });

  it('keeps the earlier link when GitHub does not say which repository the lessons go to', async () => {
    const gh = fakeGitHub({ repos: { 42: ['acme/blog', 'acme/shop'] } });
    const { app, session, project, store, user, call } = await setup(config, gh);
    await store.addLesson(user.id, project.id, { kind: 'fact', text: 'Money is in pence.', path: null }, null, null);
    const person = personCookie(await callback(app, session, { code: 'good-code', installation_id: '42', state: await installState(app, session, project.id) }));
    const pick = (repo: string) => call('PUT', `/api/projects/${project.id}/github`, { repo }, person);
    assert.equal((await pick('acme/shop')).status, 502);
    assert.equal((await store.getGithub(user.id, project.id))!.repo, null);
    gh.state.ids['acme/shop'] = 77;
    assert.equal((await pick('acme/shop')).status, 200);
    assert.deepEqual((await store.listLessons(user.id, project.id))[0]!.repo, { id: 77, private: true });
  });

  it('connects again when the app is already installed', async () => {
    const { app, session, project, store, user } = await setup();
    const state = await connectState(app, session, project.id);
    const res = await callback(app, session, { code: 'good-code', state });
    assert.equal(res.headers.get('location'), `/app?project=${project.id}&github=connected`);
    assert.deepEqual(await store.getGithub(user.id, project.id), { installationId: 42, repo: 'acme/shop' });
  });

  it('goes on to install when the app is not installed, or only suspended', async () => {
    for (const gh of [fakeGitHub({ userInstalls: { 'good-code': [] } }), fakeGitHub({ suspended: [42] })]) {
      const { app, session, project, store, user } = await setup(config, gh);
      const state = await connectState(app, session, project.id);
      const res = await callback(app, session, { code: 'good-code', state });
      const target = new URL(res.headers.get('location')!);
      assert.equal(target.origin + target.pathname, 'https://github.com/apps/versimo/installations/new');
      assert.ok(target.searchParams.get('state'));
      assert.equal(await store.getGithub(user.id, project.id), null);
    }
  });

  it('asks which account when there are several, and checks the pick', async () => {
    const gh = fakeGitHub({ userInstalls: { 'good-code': [42, 43] }, repos: { 42: ['acme/shop'], 43: ['ada/site'] } });
    const { app, session, project, store, user } = await setup(config, gh);
    const res = await callback(app, session, { code: 'good-code', state: await connectState(app, session, project.id) });
    const target = new URL(res.headers.get('location')!, ORIGIN);
    assert.equal(target.searchParams.get('github'), 'account');
    assert.equal(target.searchParams.get('accounts'), '42:acct-42,43:acct-43');
    assert.equal(await store.getGithub(user.id, project.id), null);

    const forged = await callback(app, session, { code: 'good-code', state: await connectState(app, session, project.id, '?installation=777') });
    assert.equal(forged.headers.get('location'), `/app?project=${project.id}&github=denied`);
    const picked = await callback(app, session, { code: 'good-code', state: await connectState(app, session, project.id, '?installation=43') });
    assert.equal(picked.headers.get('location'), `/app?project=${project.id}&github=connected`);
    assert.deepEqual(await store.getGithub(user.id, project.id), { installationId: 43, repo: 'ada/site' });
  });

  it('keeps the connected repo when the app is given more repos', async () => {
    const gh = fakeGitHub({ repos: { 42: ['acme/blog', 'acme/shop'] } });
    const { app, session, project, store, user } = await setup(config, gh);
    await store.setGithub(user.id, project.id, { installationId: 42, repo: 'acme/shop' });
    const res = await callback(app, session, { code: 'good-code', state: await connectState(app, session, project.id) });
    assert.equal(res.headers.get('location'), `/app?project=${project.id}&github=connected`);
    assert.deepEqual(await store.getGithub(user.id, project.id), { installationId: 42, repo: 'acme/shop' });
  });

  it('never lists or connects a repo the person cannot push to themselves', async () => {
    const all = ['acme/secret', 'acme/shop', 'acme/wiki'];
    const some = fakeGitHub({ repos: { 42: all }, userRepos: { 42: { 'acme/shop': true, 'acme/web': true, 'acme/wiki': false } } });
    const { app, session, project, store, user, call } = await setup(config, some);
    await store.setGithub(user.id, project.id, { installationId: 42, repo: 'acme/secret' });
    const res = await callback(app, session, { code: 'good-code', state: await connectState(app, session, project.id) });
    assert.equal(res.headers.get('location'), `/app?project=${project.id}&github=choose`);
    const person = personCookie(res);
    const path = `/api/projects/${project.id}/github`;
    const got: any = await (await call('GET', path, undefined, person)).json();
    assert.deepEqual(got.repos, ['acme/shop', 'acme/web']);
    for (const repo of ['acme/secret', 'acme/wiki']) assert.equal((await call('PUT', path, { repo }, person)).status, 400, repo);
    assert.deepEqual(await store.getGithub(user.id, project.id), { installationId: 42, repo: null });

    const none = await setup(config, fakeGitHub({ repos: { 42: ['acme/secret'] }, userRepos: { 42: { 'acme/secret': false } } }));
    const single = await callback(none.app, none.session, {
      code: 'good-code',
      installation_id: '42',
      state: await installState(none.app, none.session, none.project.id),
    });
    assert.equal(single.headers.get('location'), `/app?project=${none.project.id}&github=choose`);
    assert.deepEqual(await none.store.getGithub(none.user.id, none.project.id), { installationId: 42, repo: null });
  });

  it('uses the GitHub cookie only for its own person, project and installation, for 15 minutes', async (t) => {
    const gh = fakeGitHub({ repos: { 42: ['acme/blog', 'acme/shop'] } });
    const { app, session, project, store, user, call } = await setup(config, gh);
    const res = await callback(app, session, { code: 'good-code', state: await connectState(app, session, project.id) });
    const person = personCookie(res);
    const listed = async (id: string) => ((await (await call('GET', `/api/projects/${id}/github`, undefined, person)).json()) as any).listed;
    assert.equal(await listed(project.id), true);

    const other = await store.createProject(user.id, 'Other');
    await store.setGithub(user.id, other.id, { installationId: 42, repo: null });
    assert.equal(await listed(other.id), false);
    await store.setGithub(user.id, project.id, { installationId: 43, repo: null });
    assert.equal(await listed(project.id), false);
    await store.setGithub(user.id, project.id, { installationId: 42, repo: null });
    const bad = await call('GET', `/api/projects/${project.id}/github`, undefined, 'versimo_github=v1.nope.nope');
    assert.equal(((await bad.json()) as any).listed, false);

    const stranger = await store.upsertUser({ issuer: base.issuer, subject: 'sam', email: 's@example.com', name: 'Sam' });
    const theirs = await store.createProject(stranger.id, 'Theirs');
    const cookie = `versimo_session=${await sign({ uid: stranger.id }, base.sessionSecret, 3600)}; ${person}`;
    assert.equal((await app(new Request(`${ORIGIN}/api/projects/${project.id}/github`, { headers: { cookie } }))).status, 404);
    await store.setGithub(stranger.id, theirs.id, { installationId: 42, repo: null });
    const got: any = await (await app(new Request(`${ORIGIN}/api/projects/${theirs.id}/github`, { headers: { cookie } }))).json();
    assert.equal(got.listed, false);

    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 16 * 60 * 1000);
    assert.equal(await listed(project.id), false);
  });

  it('waits for an owner when the person may only ask for the app', async () => {
    const { app, session, project, store, user, gh } = await setup();
    const state = await installState(app, session, project.id);
    const res = await callback(app, session, { code: 'good-code', setup_action: 'request', state });
    assert.equal(res.headers.get('location'), `/app?project=${project.id}&github=requested`);
    const bare = await callback(app, session, { setup_action: 'request' });
    assert.equal(bare.headers.get('location'), '/app?github=requested');
    assert.equal(await store.getGithub(user.id, project.id), null);
    assert.deepEqual(gh.state.calls, []);
  });

  it('goes back to the app when GitHub fails, and still shows the link', async () => {
    const { app, session, project, store, user, call, gh } = await setup(config, fakeGitHub());
    const ok = await callback(app, session, { code: 'good-code', state: await connectState(app, session, project.id) });
    gh.state.broken.push(42);
    const got = await call('GET', `/api/projects/${project.id}/github`, undefined, personCookie(ok));
    assert.equal(got.status, 200);
    const body: any = await got.json();
    assert.deepEqual([body.github.repo, body.repos], ['acme/shop', []]);
    assert.match(body.error, /disconnect and connect again/);

    await store.setGithub(user.id, project.id, null);
    const res = await callback(app, session, { code: 'good-code', state: await connectState(app, session, project.id) });
    assert.equal(res.headers.get('location'), `/app?project=${project.id}&github=failed`);
    assert.equal(await store.getGithub(user.id, project.id), null);
  });

  it('answers 409 on a revoked token and 502 when GitHub fails while picking a repo', async (t) => {
    const logged: string[] = [];
    t.mock.method(console, 'error', (line: string) => logged.push(line));
    const gh = fakeGitHub({ repos: { 42: ['acme/blog', 'acme/shop'] } });
    const { app, session, project, store, user, call } = await setup(config, gh);
    await store.setGithub(user.id, project.id, { installationId: 42, repo: 'acme/blog' });
    const ok = await callback(app, session, { code: 'good-code', state: await connectState(app, session, project.id) });
    const person = personCookie(ok);
    const path = `/api/projects/${project.id}/github`;
    const message = 'GitHub did not list the repositories. Try again later, or disconnect and connect again.';

    gh.state.repoFailure[42] = 401;
    const revoked = await call('PUT', path, { repo: 'acme/shop' }, person);
    assert.equal(revoked.status, 409);
    assert.deepEqual(await revoked.json(), { error: message });

    gh.state.repoFailure[42] = 500;
    const serverError = await call('PUT', path, { repo: 'acme/shop' }, person);
    assert.equal(serverError.status, 502);
    assert.deepEqual(await serverError.json(), { error: message });

    gh.state.repoFailure[42] = new TypeError('fetch failed');
    const networkError = await call('PUT', path, { repo: 'acme/shop' }, person);
    assert.equal(networkError.status, 502);
    assert.deepEqual(await networkError.json(), { error: message });

    delete gh.state.repoFailure[42];
    gh.state.tagFailure['acme/shop'] = 500;
    const versionsFailed = await call('PUT', path, { repo: 'acme/shop' }, person);
    assert.equal(versionsFailed.status, 502);
    assert.deepEqual(await versionsFailed.json(), { error: 'Could not read the repository tags from GitHub. Try again later.' });
    assert.deepEqual(await store.getGithub(user.id, project.id), { installationId: 42, repo: 'acme/blog' });
    assert.deepEqual(await store.listModules(project.id), []);

    assert.deepEqual(
      logged.map((line) => JSON.parse(line).event),
      ['github_repositories', 'github_repositories', 'github_repositories', 'github_versions'],
    );

    delete gh.state.tagFailure['acme/shop'];
    const put = await call('PUT', path, { repo: 'acme/shop' }, person);
    assert.equal(put.status, 200);
    assert.deepEqual(await put.json(), { github: { installationId: 42, repo: 'acme/shop' }, imported: ['billing'] });
  });

  it('still answers 500 when the store fails while saving a GitHub link', async () => {
    const gh = fakeGitHub({ repos: { 42: ['acme/blog', 'acme/shop'] } });
    const { app, session, project, store, call } = await setup(config, gh);
    const ok = await callback(app, session, { code: 'good-code', state: await connectState(app, session, project.id) });
    const person = personCookie(ok);
    store.setGithub = async () => {
      throw new Error('database unavailable');
    };
    const res = await call('PUT', `/api/projects/${project.id}/github`, { repo: 'acme/shop' }, person);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: 'Something went wrong' });
  });

  it('needs an installation before a repo can be picked, and disconnects', async () => {
    const { app, session, project, call, store, user } = await setup();
    assert.equal((await call('PUT', `/api/projects/${project.id}/github`, { repo: 'acme/shop' })).status, 409);
    const state = await installState(app, session, project.id);
    await callback(app, session, { code: 'good-code', installation_id: '42', state });
    assert.equal((await call('DELETE', `/api/projects/${project.id}/github`)).status, 204);
    assert.equal(await store.getGithub(user.id, project.id), null);
  });

  it('keeps GitHub routes behind the session and the app origin', async () => {
    const { app, project } = await setup();
    const anon = await app(new Request(`${ORIGIN}/api/projects/${project.id}/github`));
    assert.equal(anon.status, 401);
  });

  it('answers 503 when the GitHub app is not set up', async () => {
    const { call, project, app } = await setup(base);
    assert.equal((await call('GET', `/api/projects/${project.id}/github/install`)).status, 503);
    assert.equal((await hook(app, 'ping', {})).status, 503);
  });
});

describe('github webhook', () => {
  async function connected() {
    const ctx = await setup();
    await ctx.store.setGithub(ctx.user.id, ctx.project.id, { installationId: 42, repo: 'acme/shop' });
    return ctx;
  }

  it('adds a module when its first stable tag is pushed, once', async () => {
    const { app, call, project } = await connected();
    const payload = { ref: 'search/v1.0.0', ref_type: 'tag', repository: { full_name: 'acme/shop' }, installation: { id: 42 } };
    const res = await hook(app, 'create', payload);
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { module: 'search', version: '1.0.0', projects: 1 });
    assert.deepEqual(await (await hook(app, 'create', payload)).json(), { module: 'search', version: '1.0.0', projects: 0 });
    const { modules } = await (await call('GET', `/api/projects/${project.id}`)).json();
    assert.deepEqual(modules.map((m: any) => [m.module, m.current]), [['search', '1.0.0']]);
    const { history } = await (await call('GET', `/api/projects/${project.id}/history`)).json();
    assert.deepEqual(history.map((h: any) => h.by), ['GitHub']);
  });

  it('ignores other tags, branches, other repos and pre-releases', async () => {
    const { app, call, project } = await connected();
    for (const payload of [
      { ref: 'v1.0.0', ref_type: 'tag', repository: { full_name: 'acme/shop' }, installation: { id: 42 } },
      { ref: 'search/v1.0.0', ref_type: 'branch', repository: { full_name: 'acme/shop' }, installation: { id: 42 } },
      { ref: 'search/v2.0.0-rc.1', ref_type: 'tag', repository: { full_name: 'acme/shop' }, installation: { id: 42 } },
      { ref: 'search/v1.0.0', ref_type: 'tag', repository: { full_name: '../shop' }, installation: { id: 42 } },
      { ref: 'search/v1.0.0', ref_type: 'tag', repository: { full_name: 'acme/..' }, installation: { id: 42 } },
    ]) {
      assert.equal((await hook(app, 'create', payload)).status, 202);
    }
    await hook(app, 'create', { ref: 'search/v1.0.0', ref_type: 'tag', repository: { full_name: 'acme/blog' }, installation: { id: 42 } });
    await hook(app, 'create', { ref: 'search/v1.0.0', ref_type: 'tag', repository: { full_name: 'acme/shop' }, installation: { id: 43 } });
    assert.deepEqual((await (await call('GET', `/api/projects/${project.id}`)).json()).modules, []);
  });

  it('refuses a bad signature and needs no session or origin', async () => {
    const { app } = await connected();
    assert.equal((await hook(app, 'create', {}, 'wrong')).status, 401);
    assert.equal((await hook(app, 'ping', { zen: 'hi' })).status, 202);
  });

  /** A webhook call whose body arrives in 1 MB parts with no length given, and what was read of it. */
  function streamed(megabytes: number, headers: Record<string, string>) {
    const seen = { parts: 0, cancelled: false };
    const part = new Uint8Array(1024 * 1024).fill(0x20);
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (seen.parts === megabytes) return controller.close();
          seen.parts += 1;
          controller.enqueue(part);
        },
        cancel() {
          seen.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const init = { method: 'POST', headers: { 'x-github-event': 'ping', ...headers }, body, duplex: 'half' };
    return { seen, request: new Request(`${ORIGIN}/api/github/webhook`, init as RequestInit) };
  }
  const SIGNATURE = `sha256=${'0'.repeat(64)}`;

  it('stops reading a body once it is larger than any GitHub sends', async () => {
    const { app } = await connected();
    const { seen, request } = streamed(60, { 'x-hub-signature-256': SIGNATURE });
    assert.equal((await app(request)).status, 413);
    assert.equal(seen.parts, 26);
    assert.equal(seen.cancelled, true);
  });

  it('refuses a body that says it is too large, or has no signature, without reading it', async () => {
    const { app } = await connected();
    const large = streamed(60, { 'x-hub-signature-256': SIGNATURE, 'content-length': String(60 * 1024 * 1024) });
    assert.equal((await app(large.request)).status, 413);
    assert.equal(large.seen.parts, 0);
    const unsigned = streamed(60, {});
    assert.equal((await app(unsigned.request)).status, 401);
    assert.equal(unsigned.seen.parts, 0);
  });

  it('still takes the largest payload GitHub sends', async () => {
    const { app } = await connected();
    const empty = JSON.stringify({ zen: '' }).length;
    const res = await hook(app, 'ping', { zen: 'z'.repeat(25 * 1024 * 1024 - empty) });
    assert.equal(res.status, 202);
  });

  it('disconnects projects when the app is uninstalled', async () => {
    const { app, store, user, project } = await connected();
    const res = await hook(app, 'installation', { action: 'deleted', installation: { id: 42 } });
    assert.deepEqual(await res.json(), { cleared: 1 });
    assert.equal(await store.getGithub(user.id, project.id), null);
  });

  it('refuses a signed body that is not a JSON object', async () => {
    const { app } = await connected();
    for (const event of ['installation', 'create', 'pull_request', 'ping']) {
      for (const payload of [null, [], 'text', 42]) {
        const res = await hook(app, event, payload);
        assert.equal(res.status, 400, `${event} ${JSON.stringify(payload)}`);
      }
    }
  });

  it('ignores a webhook whose installation id is not a positive safe integer', async () => {
    const { app, store, user, project } = await connected();
    const seen: number[] = [];
    const clear = store.clearInstallation.bind(store);
    store.clearInstallation = async (id: number) => {
      seen.push(id);
      if (!Number.isSafeInteger(id)) throw new Error('invalid input syntax for type bigint');
      return clear(id);
    };
    const forRepo = store.projectsForRepo.bind(store);
    store.projectsForRepo = async (id: number, repo: string) => {
      seen.push(id);
      if (!Number.isSafeInteger(id)) throw new Error('invalid input syntax for type bigint');
      return forRepo(id, repo);
    };

    const rawHook = (event: string, body: string) =>
      app(
        new Request(`${ORIGIN}/api/github/webhook`, {
          method: 'POST',
          headers: {
            'x-github-event': event,
            'x-hub-signature-256': `sha256=${createHmac('sha256', 'hook-secret').update(body).digest('hex')}`,
          },
          body,
        }),
      );

    for (const id of [1.5, Number.MAX_SAFE_INTEGER + 1, true, '42', 0, -1]) {
      const del = await hook(app, 'installation', { action: 'deleted', installation: { id } });
      assert.equal(del.status, 202, String(id));
      assert.deepEqual(await del.json(), { ignored: true });

      const tag = await hook(app, 'create', {
        ref: 'search/v1.0.0',
        ref_type: 'tag',
        repository: { full_name: 'acme/shop' },
        installation: { id },
      });
      assert.equal(tag.status, 202, String(id));
      assert.deepEqual(await tag.json(), { ignored: true });
    }
    const huge = await rawHook('installation', '{"action":"deleted","installation":{"id":1e400}}');
    assert.equal(huge.status, 202);
    assert.deepEqual(await huge.json(), { ignored: true });
    assert.deepEqual(seen, []);
    assert.deepEqual(await store.getGithub(user.id, project.id), { installationId: 42, repo: 'acme/shop' });
  });
});
