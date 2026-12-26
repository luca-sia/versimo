/** Signed cookies and PKCE, on Web Crypto only, so they run in Workers and Node. */

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function pkceChallenge(verifier: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(verifier))));
}

async function key(secret: string): Promise<CryptoKey> {
  if (secret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

export interface TokenOptions {
  purpose?: string;
  now?: number;
}

function tokenOptions(options?: number | TokenOptions): { purpose?: string; now: number } {
  if (typeof options === 'number') return { now: options };
  return { purpose: options?.purpose, now: options?.now ?? Date.now() };
}

/** `payload.signature`, with an expiry and optional purpose inside the payload. */
export async function sign(
  value: object,
  secret: string,
  ttlSeconds: number,
  options?: number | TokenOptions,
): Promise<string> {
  const { purpose, now } = tokenOptions(options);
  if (purpose === '') throw new Error('Token purpose must not be empty');
  const payload: Record<string, unknown> = { ...value, exp: Math.floor(now / 1000) + ttlSeconds };
  if (purpose !== undefined) payload.purpose = purpose;
  else delete payload.purpose;
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await key(secret), enc.encode(body)));
  return `${body}.${b64url(sig)}`;
}

/** The payload, or null when the token is missing, tampered with, expired or for another purpose. */
export async function verify<T>(
  token: string | undefined,
  secret: string,
  options?: number | TokenOptions,
): Promise<T | null> {
  if (!token) return null;
  const { purpose, now } = tokenOptions(options);
  if (purpose === '') return null;
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined) return null;
  try {
    const ok = await crypto.subtle.verify('HMAC', await key(secret), fromB64url(sig), enc.encode(body));
    if (!ok) return null;
    const value = JSON.parse(dec.decode(fromB64url(body))) as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.exp !== 'number' || !Number.isFinite(record.exp) || record.exp * 1000 <= now) return null;
    const got = Object.hasOwn(record, 'purpose') ? record.purpose : undefined;
    if (got !== purpose) return null;
    return record as T;
  } catch {
    return null;
  }
}

export function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get('cookie');
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export function cookie(name: string, value: string, path: string, maxAge: number): string {
  return `${name}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}
