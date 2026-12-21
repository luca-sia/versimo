import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import { createApp, type Config } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';
import { createOidc } from '../src/oidc.js';
import { END_SESSION, fakeIdp, goodCode, ISSUER, LOGOUT_EVENT, newKey, type FakeIdp, type Tamper } from './idp.js';

const config: Config = {
  issuer: ISSUER,
  clientId: 'versimo',
  clientSecret: 'client secret',
  sessionSecret: 'a-session-secret-that-is-long-enough-1234',
  appOrigin: 'https://versimo.test',
};
const ORIGIN = config.appOrigin;
const BACK_CHANNEL = `${ORIGIN}/api/auth/back-channel-logout`;
const FORM = 'application/x-www-form-urlencoded';

type App = ReturnType<typeof createApp>;

function cookiesOf(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of res.headers.getSetCookie()) {
    const pair = line.split(';')[0]!;
    const i = pair.indexOf('=');
    out[pair.slice(0, i)] = pair.slice(i + 1);
  }
  return out;
}

/** Signs the test user in and returns the cookies a browser would hold. */
async function signIn(app: App) {
  const start = await app(new Request(`${ORIGIN}/api/auth/login`));
  const target = new URL(start.headers.get('location')!);
  const res = await app(
    new Request(`${ORIGIN}/app/callback?code=${goodCode(target)}&state=${target.searchParams.get('state')}`, {
      headers: { cookie: `versimo_signin=${cookiesOf(start).versimo_signin}` },
    }),
  );
  const set = cookiesOf(res);
  return {
    res,
    session: `versimo_session=${set.versimo_session}`,
    idToken: set.versimo_id_token,
  };
}

const me = async (app: App, cookie: string) =>
  ((await (await app(new Request(`${ORIGIN}/api/me`, { headers: { cookie } }))).json()) as { user: { name: string } | null }).user;

const post = (app: App, token: string | string[], headers: Record<string, string> = {}) => {
  const body = new URLSearchParams();
  for (const t of [token].flat()) body.append('logout_token', t);
  return app(new Request(BACK_CHANNEL, { method: 'POST', headers: { 'content-type': FORM, ...headers }, body: body.toString() }));
};

function setUp(sub = 'test-user', tamper: Tamper = {}) {
  const idp = fakeIdp(sub, 'Test User', tamper);
  const store = new MemoryStore();
  const app = createApp({ store, config, fetch: idp.fetch });
  return { idp, store, app };
}

describe('logout token checks', () => {
  const check = async (make: (idp: FakeIdp) => Promise<string>, tamper: Tamper = {}) => {
    const idp = fakeIdp('test-user', 'Test User', tamper);
    return createOidc(ISSUER, idp.fetch).logoutToken(await make(idp), { clientId: 'versimo' });
  };

  it('gives the session id and the token id of a good token', async () => {
    const ended = await check((idp) => idp.logoutToken('sid-1', { claims: { jti: 'jti-1' } }));
    assert.deepEqual(ended, { sid: 'sid-1', jti: 'jti-1' });
  });

  it('takes an audience list that names only this client', async () => {
    const ended = await check((idp) => idp.logoutToken('sid-1', { claims: { aud: ['versimo'] } }));
    assert.equal(ended.sid, 'sid-1');
  });

  const now = () => Math.floor(Date.now() / 1000);
  const bad: [string, () => Promise<{ claims?: Record<string, unknown>; header?: Record<string, unknown>; signWith?: CryptoKey }>][] = [
    ['another issuer', async () => ({ claims: { iss: 'https://evil.example' } })],
    ['another audience', async () => ({ claims: { aud: 'someone-else' } })],
    ['two audiences', async () => ({ claims: { aud: ['versimo', 'someone-else'] } })],
    ['a signature by another key', async () => ({ signWith: (await newKey()).privateKey })],
    ['no algorithm', async () => ({ header: { alg: 'none' } })],
    ['a symmetric algorithm', async () => ({ header: { alg: 'HS256' } })],
    ['a critical header', async () => ({ header: { crit: ['x'] } })],
    ['the ID token type', async () => ({ header: { typ: 'JWT' } })],
    ['no type', async () => ({ header: { typ: undefined } })],
    ['no events claim', async () => ({ claims: { events: undefined } })],
    ['another event', async () => ({ claims: { events: { 'http://schemas.openid.net/event/other': {} } } })],
    ['an event that is not an object', async () => ({ claims: { events: { [LOGOUT_EVENT]: true } } })],
    ['an event that is a list', async () => ({ claims: { events: { [LOGOUT_EVENT]: [] } } })],
    ['a nonce', async () => ({ claims: { nonce: 'n' } })],
    ['no session id', async () => ({ claims: { sid: undefined } })],
    ['an empty session id', async () => ({ claims: { sid: '' } })],
    ['a session id that is too long', async () => ({ claims: { sid: 'x'.repeat(256) } })],
    ['a session id that is not text', async () => ({ claims: { sid: 7 } })],
    ['no token id', async () => ({ claims: { jti: undefined } })],
    ['a token id that is too long', async () => ({ claims: { jti: 'x'.repeat(256) } })],
    ['an expired token', async () => ({ claims: { iat: now() - 200, exp: now() - 100 } })],
    ['no expiry', async () => ({ claims: { exp: undefined } })],
    ['a token from the future', async () => ({ claims: { iat: now() + 600, exp: now() + 900 } })],
    ['a token issued too long ago', async () => ({ claims: { iat: now() - 3600, exp: now() + 3600 } })],
    ['no issue time', async () => ({ claims: { iat: undefined } })],
  ];
  for (const [name, tamper] of bad) {
    it(`refuses ${name}`, async () => {
      const t = await tamper();
      await assert.rejects(check((idp) => idp.logoutToken('sid-1', t)), /^Error: logout-token-/);
    });
  }

  it('refuses an ID token and anything that is not a token', async () => {
    const { idp, app } = setUp();
    const { idToken } = await signIn(app);
    const oidc = createOidc(ISSUER, idp.fetch);
    for (const token of [idToken, '', 'a.b', 'a.b.c', undefined, 7]) {
      await assert.rejects(oidc.logoutToken(token, { clientId: 'versimo' }));
    }
  });

  it('reads the end session address from discovery, when it is published over https', async () => {
    assert.equal((await createOidc(ISSUER, fakeIdp().fetch).endpoints()).endSession, END_SESSION);
    const without = fakeIdp('u', 'U', { discovery: { end_session_endpoint: undefined } });
    assert.equal((await createOidc(ISSUER, without.fetch).endpoints()).endSession, undefined);
    const plain = fakeIdp('u', 'U', { discovery: { end_session_endpoint: 'http://accounts.example/end' } });
    await assert.rejects(createOidc(ISSUER, plain.fetch).endpoints(), /discovery-end_session_endpoint/);
  });
});

describe('POST /api/auth/back-channel-logout', () => {
  it('answers 200 with no body, never cached, and needs no session or origin', async () => {
    const { idp, app } = setUp();
    const res = await post(app, await idp.logoutToken());
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(await res.text(), '');
  });

  it('answers 400 invalid_request, with no reason, for a token that fails a check', async () => {
    const { idp, app } = setUp();
    const res = await post(app, await idp.logoutToken('sid-1', { claims: { aud: 'someone-else' } }));
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { error: 'invalid_request' });
  });

  it('takes each token once', async () => {
    const { idp, app } = setUp();
    const token = await idp.logoutToken();
    assert.equal((await post(app, token)).status, 200);
    assert.equal((await post(app, token)).status, 400);
  });

  it('refuses a body that is not one form field', async () => {
    const { idp, app } = setUp();
    const token = await idp.logoutToken();
    const send = (init: RequestInit) => app(new Request(BACK_CHANNEL, { method: 'POST', ...init }));
    const refused = [
      await post(app, [token, await idp.logoutToken()]),
      await post(app, []),
      await send({ headers: { 'content-type': 'application/json' }, body: JSON.stringify({ logout_token: token }) }),
      await send({ body: `logout_token=${token}` }),
      await send({ headers: { 'content-type': FORM }, body: `logout_token=${token}&pad=${'x'.repeat(17 * 1024)}` }),
      await app(new Request(`${BACK_CHANNEL}?logout_token=${token}`, { method: 'POST', headers: { 'content-type': FORM } })),
    ];
    for (const res of refused) {
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: 'invalid_request' });
    }
    assert.equal((await post(app, token)).status, 200);
  });

  it('fetches the keys at most once in 30 seconds for key ids it does not know', async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
      const { idp, app } = setUp();
      const fetches = () => idp.calls.filter((c) => c.url.endsWith('/jwks')).length;
      for (let i = 0; i < 20; i++) {
        const res = await post(app, await idp.logoutToken('sid-1', { header: { kid: `unknown-${i}` } }));
        assert.equal(res.status, 400);
      }
      assert.equal(fetches(), 1);

      await idp.rotate();
      const rotated = await idp.logoutToken();
      assert.equal((await post(app, rotated)).status, 400);
      assert.equal(fetches(), 1);
      mock.timers.tick(31_000);
      assert.equal((await post(app, await idp.logoutToken())).status, 200);
      assert.equal(fetches(), 2);
    } finally {
      mock.timers.reset();
    }
  });

  it('waits the same 30 seconds after a key fetch that failed', async () => {
    const idp = fakeIdp('test-user', 'Test User');
    let asked = 0;
    const down: typeof fetch = async (input, init) => {
      if (!String(input).endsWith('/jwks')) return idp.fetch(input, init);
      asked++;
      return new Response('', { status: 503 });
    };
    const app = createApp({ store: new MemoryStore(), config, fetch: down });
    for (let i = 0; i < 5; i++) assert.equal((await post(app, await idp.logoutToken())).status, 400);
    assert.equal(asked, 1);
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
    const request = new Request(BACK_CHANNEL, {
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

  it('is a POST only', async () => {
    const { app } = setUp();
    assert.notEqual((await app(new Request(BACK_CHANNEL))).status, 200);
  });

  it('answers 500, so the issuer tries again, when the store is down', async () => {
    const { idp, store } = setUp();
    store.endSession = async () => {
      throw new Error('down');
    };
    const app = createApp({ store, config, fetch: idp.fetch });
    assert.equal((await post(app, await idp.logoutToken())).status, 500);
  });
});

describe('one sign-out everywhere', () => {
  it('keeps the account session id and ends the Versimo session when the account signs out', async () => {
    const { idp, app } = setUp();
    const { session } = await signIn(app);
    assert.equal((await me(app, session))?.name, 'Test User');
    const created = await app(
      new Request(`${ORIGIN}/api/projects`, {
        method: 'POST',
        headers: { cookie: session, origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Shop' }),
      }),
    );
    assert.equal(created.status, 201);

    assert.equal((await post(app, await idp.logoutToken('sid-test-user'))).status, 200);

    assert.equal(await me(app, session), null);
    const list = await app(new Request(`${ORIGIN}/api/projects`, { headers: { cookie: session } }));
    assert.equal(list.status, 401);
    const write = await app(
      new Request(`${ORIGIN}/api/projects`, {
        method: 'POST',
        headers: { cookie: session, origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Again' }),
      }),
    );
    assert.equal(write.status, 401);
  });

  it('leaves other sessions of the same person alone, and a new sign in works', async () => {
    const idp = fakeIdp('test-user', 'Test User');
    const elsewhere = fakeIdp('test-user', 'Test User', { claims: { sid: 'sid-phone' } });
    const store = new MemoryStore();
    const app = createApp({ store, config, fetch: idp.fetch });
    const phone = createApp({ store, config, fetch: elsewhere.fetch });
    const laptop = await signIn(app);
    const other = await signIn(phone);

    assert.equal((await post(app, await idp.logoutToken('sid-test-user'))).status, 200);

    assert.equal(await me(app, laptop.session), null);
    assert.equal((await me(phone, other.session))?.name, 'Test User');
  });

  it('does not end anything for a token that fails a check', async () => {
    const { idp, app } = setUp();
    const { session } = await signIn(app);
    const forged = await idp.logoutToken('sid-test-user', { signWith: (await newKey()).privateKey });
    assert.equal((await post(app, forged)).status, 400);
    assert.equal((await me(app, session))?.name, 'Test User');
  });

  it('still signs in when the issuer sends no session id', async () => {
    const { app } = setUp('test-user', { claims: { sid: undefined } });
    const { session } = await signIn(app);
    assert.equal((await me(app, session))?.name, 'Test User');
  });

  it('refuses a sign in whose session id is not short text', async () => {
    for (const sid of [7, '', 'x'.repeat(256)]) {
      const { app } = setUp('test-user', { claims: { sid } });
      const { res } = await signIn(app);
      assert.equal(res.headers.get('location'), '/app?signin=failed');
    }
  });

  it('keeps the ID token in a cookie only the sign-out path receives', async () => {
    const { app } = setUp();
    const { res } = await signIn(app);
    const set = res.headers.getSetCookie().find((c) => c.startsWith('versimo_id_token='))!;
    assert.match(set, /; Path=\/api\/auth\/logout; /);
    assert.match(set, /HttpOnly; Secure; SameSite=Lax$/);
  });

  it('signs out by clearing both cookies and naming the account sign-out address', async () => {
    const { app } = setUp();
    const { idToken } = await signIn(app);
    const res = await app(
      new Request(`${ORIGIN}/api/auth/logout`, { method: 'POST', headers: { cookie: `versimo_id_token=${idToken}` } }),
    );
    assert.equal(res.status, 200);
    const cleared = res.headers.getSetCookie();
    assert.ok(cleared.some((c) => c.startsWith('versimo_session=; Path=/; Max-Age=0')));
    assert.ok(cleared.some((c) => c.startsWith('versimo_id_token=; Path=/api/auth/logout; Max-Age=0')));
    const { ok, next } = (await res.json()) as { ok: boolean; next: string };
    assert.equal(ok, true);
    const target = new URL(next);
    assert.equal(target.origin + target.pathname, END_SESSION);
    assert.equal(target.searchParams.get('id_token_hint'), idToken);
    assert.equal(target.searchParams.get('client_id'), 'versimo');
    assert.equal(target.searchParams.get('post_logout_redirect_uri'), `${ORIGIN}/app`);
  });

  it('signs out at Versimo only when there is no ID token or no account sign-out address', async () => {
    const { app } = setUp();
    const bare = await app(new Request(`${ORIGIN}/api/auth/logout`, { method: 'POST' }));
    assert.deepEqual(await bare.json(), { ok: true, next: null });

    const old = setUp('test-user', { discovery: { end_session_endpoint: undefined } });
    const { idToken } = await signIn(old.app);
    const res = await old.app(
      new Request(`${ORIGIN}/api/auth/logout`, { method: 'POST', headers: { cookie: `versimo_id_token=${idToken}` } }),
    );
    assert.deepEqual(await res.json(), { ok: true, next: null });
    assert.ok(res.headers.getSetCookie().some((c) => c.startsWith('versimo_session=; ')));
  });
});
