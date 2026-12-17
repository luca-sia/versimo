/** A fake issuer for the tests: discovery, keys, and a token endpoint that signs real RS256 ID tokens. */

import { b64url, pkceChallenge } from '../src/session.js';

export const ISSUER = 'https://accounts.example/api/auth';
const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };

export const newKey = () =>
  crypto.subtle.generateKey(
    { ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ['sign', 'verify'],
  );

const encode = (json: string) => b64url(new TextEncoder().encode(json));
const part = (value: object) => encode(JSON.stringify(value));

export interface Tamper {
  claims?: Record<string, unknown>;
  header?: Record<string, unknown>;
  /** Rewrites the claims JSON, for values `JSON.stringify` cannot write. */
  rewrite?: (claims: string) => string;
  /** Changes the published key. */
  jwk?: Record<string, unknown>;
  /** Signs with this key instead of the published one. */
  signWith?: CryptoKey;
  discovery?: Record<string, unknown>;
  userinfo?: Record<string, unknown>;
  idToken?: null;
}

export interface FakeIdp {
  fetch: typeof fetch;
  calls: { url: string; body?: string; auth?: string | null }[];
  /** Publishes a new signing key under a new key id. */
  rotate(): Promise<void>;
  /** A signed logout token for the session id, as the issuer posts to the back channel. */
  logoutToken(sid?: string, tamper?: Pick<Tamper, 'claims' | 'header' | 'signWith'>): Promise<string>;
  /** A signed account data token, as the issuer posts to the address ending account-data. */
  accountDataToken(action?: string, tamper?: Pick<Tamper, 'claims' | 'header' | 'signWith'>): Promise<string>;
}

export const LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';
export const ACCOUNT_DATA_EVENT = 'https://lucasia.ai/event/account-data';
export const END_SESSION = `${ISSUER}/oauth2/end-session`;

/** The code the fake accepts for a sign in. It carries the nonce and challenge, as the issuer's stored code would. */
export const goodCode = (authorize: URL) =>
  `good-code.${authorize.searchParams.get('nonce')}.${authorize.searchParams.get('code_challenge')}`;

export function fakeIdp(sub = 'user-catalin', name = 'Catalin', tamper: Tamper = {}): FakeIdp {
  const calls: FakeIdp['calls'] = [];
  let current: Promise<CryptoKeyPair> | undefined;
  let kid = 1;
  const keys = () => (current ??= newKey());
  const signed = async (head: string, body: string, signWith?: CryptoKey) => {
    const signature = await crypto.subtle.sign(
      RSA,
      signWith ?? (await keys()).privateKey,
      new TextEncoder().encode(`${head}.${body}`),
    );
    return `${head}.${body}.${b64url(new Uint8Array(signature))}`;
  };
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, body: init?.body ? String(init.body) : undefined, auth: headers.get('authorization') });
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth2/authorize`,
        token_endpoint: `${ISSUER}/oauth2/token`,
        userinfo_endpoint: `${ISSUER}/oauth2/userinfo`,
        jwks_uri: `${ISSUER}/jwks`,
        end_session_endpoint: END_SESSION,
        ...tamper.discovery,
      });
    }
    if (url === `${ISSUER}/jwks`) {
      const jwk = await crypto.subtle.exportKey('jwk', (await keys()).publicKey);
      return Response.json({ keys: [{ ...jwk, kid: `key-${kid}`, ...tamper.jwk }] });
    }
    if (url === `${ISSUER}/oauth2/token`) {
      const form = new URLSearchParams(String(init?.body));
      const [code, nonce, challenge] = (form.get('code') ?? '').split('.');
      if (code !== 'good-code' || (await pkceChallenge(form.get('code_verifier') ?? '')) !== challenge) {
        return new Response('{"error":"invalid_grant"}', { status: 400 });
      }
      const now = Math.floor(Date.now() / 1000);
      const head = part({ alg: 'RS256', kid: `key-${kid}`, ...tamper.header });
      const claims = JSON.stringify({ iss: ISSUER, aud: 'versimo', sub, sid: `sid-${sub}`, nonce, iat: now, exp: now + 600, ...tamper.claims });
      const body = encode(tamper.rewrite?.(claims) ?? claims);
      return Response.json({
        access_token: `token-for-${sub}`,
        token_type: 'Bearer',
        id_token: tamper.idToken === null ? undefined : await signed(head, body, tamper.signWith),
      });
    }
    if (url === `${ISSUER}/oauth2/userinfo`) {
      if (headers.get('authorization') !== `Bearer token-for-${sub}`) return new Response('', { status: 401 });
      return Response.json({ sub, name, email: `${sub}@example.com`, email_verified: true, ...tamper.userinfo });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;
  return {
    fetch: f,
    calls,
    async rotate() {
      kid += 1;
      current = newKey();
      await current;
    },
    async logoutToken(sid = `sid-${sub}`, t = {}) {
      const now = Math.floor(Date.now() / 1000);
      const head = part({ alg: 'RS256', typ: 'logout+jwt', kid: `key-${kid}`, ...t.header });
      const claims = {
        iss: ISSUER,
        aud: 'versimo',
        sub,
        sid,
        iat: now,
        exp: now + 120,
        jti: crypto.randomUUID(),
        events: { [LOGOUT_EVENT]: {} },
        ...t.claims,
      };
      return signed(head, part(claims), t.signWith);
    },
    async accountDataToken(action = 'export', t = {}) {
      const now = Math.floor(Date.now() / 1000);
      const head = part({ alg: 'RS256', typ: 'account-data+jwt', kid: `key-${kid}`, ...t.header });
      const claims = {
        iss: ISSUER,
        aud: 'versimo',
        sub,
        iat: now,
        exp: now + 120,
        jti: crypto.randomUUID(),
        events: { [ACCOUNT_DATA_EVENT]: { action } },
        ...t.claims,
      };
      return signed(head, part(claims), t.signWith);
    },
  };
}
