/** The sign in issuer: its discovery document, its signing keys and the ID and logout token checks. Web Crypto only. */

import { fromB64url } from './session.js';

const TTL = 3600 * 1000;
const SKEW = 60;
const LOGOUT_MAX_AGE = 300;
const KEYS_COOLDOWN = 30 * 1000;
const LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';
const ACCOUNT_DATA_EVENT = 'https://lucasia.ai/event/account-data';
const ACCOUNT_DATA_TYPE = 'account-data+jwt';
export const ACCOUNT_DATA_ACTIONS = ['export', 'check', 'erase'] as const;
export type AccountDataAction = (typeof ACCOUNT_DATA_ACTIONS)[number];

export interface Endpoints {
  authorize: string;
  token: string;
  userinfo: string;
  jwks: string;
  /** Where a browser goes to sign out of the account. Absent when the issuer has none. */
  endSession?: string;
}

interface Jwk {
  kid?: string;
  kty?: string;
  n?: string;
  e?: string;
  alg?: string;
  use?: string;
  key_ops?: string[];
}

/** A JSON number can parse to infinity, which is not a time. */
const isTime = (value: unknown): value is number => Number.isFinite(value);

const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 255;

export interface Oidc {
  endpoints(): Promise<Endpoints>;
  /**
   * The subject of an ID token that passes every check, and the account session it belongs to
   * (null when the issuer names none). Throws a short reason otherwise.
   */
  identity(idToken: unknown, expected: { clientId: string; nonce: string }): Promise<{ subject: string; sid: string | null }>;
  /** The account session a back channel logout token ends, and the token's own id. Throws a short reason otherwise. */
  logoutToken(token: unknown, expected: { clientId: string }): Promise<{ sid: string; jti: string }>;
  /**
   * The person, the action and the token id of a token from the issuer that asks this app to export, check or erase
   * one person's data. Throws a short reason otherwise.
   */
  accountDataToken(
    token: unknown,
    expected: { clientId: string },
  ): Promise<{ subject: string; action: AccountDataAction; jti: string }>;
}

type Kind = 'id-token' | 'logout-token' | 'account-data-token';

function decode(part: string, kind: Kind): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(fromB64url(part)));
  } catch {
    throw new Error(`${kind}-shape`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${kind}-shape`);
  return value as Record<string, unknown>;
}

/** Keeps what it fetched for an hour, so make one per process and reuse it. */
export function createOidc(issuer: string, doFetch: typeof fetch): Oidc {
  let discovered: { value: Endpoints; until: number } | null = null;
  let published: { value: Jwk[]; at: number } | null = null;
  let keysAskedAt = -Infinity;

  async function get(url: string, what: string): Promise<Record<string, unknown>> {
    const res = await doFetch(url, { headers: { accept: 'application/json' }, redirect: 'manual' });
    if (!res.ok) throw new Error(`${what}-${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  }

  async function endpoints(): Promise<Endpoints> {
    if (discovered && discovered.until > Date.now()) return discovered.value;
    const doc = await get(`${issuer}/.well-known/openid-configuration`, 'discovery');
    if (doc.issuer !== issuer) throw new Error('discovery-issuer');
    const issuerOrigin = new URL(issuer).origin;
    const url = (key: string) => {
      const value = doc[key];
      if (typeof value !== 'string' || !value.startsWith('https://')) throw new Error(`discovery-${key}`);
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        throw new Error(`discovery-${key}`);
      }
      if (parsed.origin !== issuerOrigin) throw new Error(`discovery-${key}`);
      return value;
    };
    const value: Endpoints = {
      authorize: url('authorization_endpoint'),
      token: url('token_endpoint'),
      userinfo: url('userinfo_endpoint'),
      jwks: url('jwks_uri'),
    };
    if (doc.end_session_endpoint !== undefined) value.endSession = url('end_session_endpoint');
    discovered = { value, until: Date.now() + TTL };
    return value;
  }

  /**
   * A key id that is not in the cached set fetches the set again, so a rotated key works at once.
   * Logout and account data tokens come from anyone, so for them that happens at most once per cooldown.
   */
  async function signingKey(kid: unknown, kind: Kind): Promise<Jwk> {
    const find = (keys: Jwk[]) =>
      keys.find(
        (k) =>
          k.kid === kid &&
          k.kty === 'RSA' &&
          (k.alg ?? 'RS256') === 'RS256' &&
          (k.use ?? 'sig') === 'sig' &&
          (k.key_ops?.includes('verify') ?? true),
      );
    const age = published ? Date.now() - published.at : Infinity;
    const cached = published && age < TTL ? find(published.value) : undefined;
    if (cached) return cached;
    if (kind !== 'id-token' && Date.now() - keysAskedAt < KEYS_COOLDOWN) throw new Error(`${kind}-key`);
    keysAskedAt = Date.now();
    const body = await get((await endpoints()).jwks, 'jwks');
    published = { value: Array.isArray(body.keys) ? (body.keys as Jwk[]) : [], at: Date.now() };
    const key = find(published.value);
    if (!key) throw new Error(`${kind}-key`);
    return key;
  }

  /** The header and claims of a token this issuer signed, for this client, that is in date. */
  async function verified(token: unknown, clientId: string, kind: Kind) {
    if (typeof token !== 'string') throw new Error(`${kind}-missing`);
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error(`${kind}-shape`);
    const [head, body, signature] = parts as [string, string, string];
    const header = decode(head, kind);
    if (header.alg !== 'RS256') throw new Error(`${kind}-alg`);
    // No header extension is supported, so none may be marked critical.
    if (header.crit !== undefined) throw new Error(`${kind}-crit`);
    const { n, e } = await signingKey(header.kid, kind);
    const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n, e }, algorithm, false, ['verify']);
    const signed = new TextEncoder().encode(`${head}.${body}`);
    if (!(await crypto.subtle.verify(algorithm, key, fromB64url(signature), signed))) {
      throw new Error(`${kind}-signature`);
    }
    const claims = decode(body, kind);
    const now = Math.floor(Date.now() / 1000);
    if (claims.iss !== issuer) throw new Error(`${kind}-issuer`);
    // A list is accepted only when this client is the one audience in it.
    const aud = Array.isArray(claims.aud) && claims.aud.length === 1 ? claims.aud[0] : claims.aud;
    if (aud !== clientId) throw new Error(`${kind}-audience`);
    if (!isTime(claims.exp) || claims.exp < now - SKEW) throw new Error(`${kind}-expired`);
    if (!isTime(claims.iat) || claims.iat > now + SKEW) throw new Error(`${kind}-future`);
    if (claims.nbf !== undefined && (!isTime(claims.nbf) || claims.nbf > now + SKEW)) {
      throw new Error(`${kind}-not-yet-valid`);
    }
    return { header, claims, now, iat: claims.iat };
  }

  async function identity(idToken: unknown, expected: { clientId: string; nonce: string }) {
    const { claims } = await verified(idToken, expected.clientId, 'id-token');
    if (claims.nonce !== expected.nonce) throw new Error('id-token-nonce');
    if (typeof claims.sub !== 'string' || claims.sub === '') throw new Error('id-token-subject');
    if (claims.sid !== undefined && !isId(claims.sid)) throw new Error('id-token-session');
    return { subject: claims.sub, sid: claims.sid ?? null };
  }

  async function logoutToken(token: unknown, expected: { clientId: string }) {
    const { header, claims, now, iat } = await verified(token, expected.clientId, 'logout-token');
    // The type keeps an ID token from being replayed here as a logout token.
    if (header.typ !== 'logout+jwt') throw new Error('logout-token-type');
    if (iat < now - LOGOUT_MAX_AGE - SKEW) throw new Error('logout-token-old');
    const events = claims.events;
    const event = typeof events === 'object' && events !== null ? (events as Record<string, unknown>)[LOGOUT_EVENT] : undefined;
    if (typeof event !== 'object' || event === null || Array.isArray(event)) throw new Error('logout-token-event');
    if (claims.nonce !== undefined) throw new Error('logout-token-nonce');
    if (!isId(claims.sid)) throw new Error('logout-token-session');
    if (!isId(claims.jti)) throw new Error('logout-token-id');
    return { sid: claims.sid, jti: claims.jti };
  }

  async function accountDataToken(token: unknown, expected: { clientId: string }) {
    const { header, claims, now, iat } = await verified(token, expected.clientId, 'account-data-token');
    // The type keeps an ID token or a logout token from passing as one.
    if (header.typ !== ACCOUNT_DATA_TYPE) throw new Error('account-data-token-type');
    if (iat < now - LOGOUT_MAX_AGE - SKEW) throw new Error('account-data-token-old');
    const events = claims.events;
    const event = typeof events === 'object' && events !== null ? (events as Record<string, unknown>)[ACCOUNT_DATA_EVENT] : undefined;
    if (typeof event !== 'object' || event === null || Array.isArray(event)) throw new Error('account-data-token-event');
    const action = (event as Record<string, unknown>).action;
    if (!ACCOUNT_DATA_ACTIONS.includes(action as AccountDataAction)) throw new Error('account-data-token-action');
    if (!isId(claims.sub)) throw new Error('account-data-token-subject');
    if (!isId(claims.jti)) throw new Error('account-data-token-id');
    return { subject: claims.sub, action: action as AccountDataAction, jti: claims.jti };
  }

  return { endpoints, identity, logoutToken, accountDataToken };
}
