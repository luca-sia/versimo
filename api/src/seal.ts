/**
 * Seals short secrets, such as a PostHog key or a customer's own Anthropic key, with AES-GCM.
 * Web Crypto only, so it runs in Workers and Node.
 *
 * v1: the AES key is derived from SESSION_SECRET with HKDF.
 * v2: envelope sealing. A fresh data key from the KMS (OVHcloud KMS, an HSM protected service key)
 *     seals the text, and only the KMS can unwrap that data key. Used whenever a KMS is set.
 * unseal reads both, so values sealed before the KMS was switched on keep working.
 */

import { b64url, fromB64url } from './session.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

/** A key service that hands out data keys and unwraps them again. */
export interface Kms {
  /** A new 256 bit data key, plain, and wrapped by the service key. */
  dataKey(): Promise<{ key: Uint8Array; wrapped: string }>;
  /** The plain data key, or a thrown error when the KMS refuses it. */
  unwrap(wrapped: string): Promise<Uint8Array>;
}

/** A separate AES key for each purpose, derived from SESSION_SECRET with HKDF. */
async function aesKey(secret: string, purpose: string): Promise<CryptoKey> {
  if (secret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
  const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('versimo'), info: enc.encode(purpose) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

const rawKey = (key: Uint8Array) =>
  crypto.subtle.importKey('raw', new Uint8Array(key), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);

/** `v1.<iv>.<ciphertext>`, or with a KMS `v2.<wrapped key>.<iv>.<ciphertext>`, all base64url. */
export async function seal(text: string, secret: string, purpose: string, kms?: Kms): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  if (kms) {
    const { key, wrapped } = await kms.dataKey();
    if (key.length !== 32) throw new Error('The KMS data key must be 256 bits');
    // The purpose is bound as additional data, so a value cannot be read under another purpose.
    const out = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(purpose) },
      await rawKey(key),
      enc.encode(text),
    );
    key.fill(0);
    return `v2.${b64url(enc.encode(wrapped))}.${b64url(iv)}.${b64url(new Uint8Array(out))}`;
  }
  const out = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(secret, purpose), enc.encode(text));
  return `v1.${b64url(iv)}.${b64url(new Uint8Array(out))}`;
}

/** The text, or null when the value was not sealed with this secret, KMS and purpose. */
export async function unseal(sealed: string, secret: string, purpose: string, kms?: Kms): Promise<string | null> {
  const parts = sealed.split('.');
  try {
    if (parts[0] === 'v1' && parts.length === 3 && parts[1] && parts[2]) {
      const out = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: fromB64url(parts[1]) },
        await aesKey(secret, purpose),
        fromB64url(parts[2]),
      );
      return dec.decode(out);
    }
    if (parts[0] === 'v2' && parts.length === 4 && parts[1] && parts[2] && parts[3]) {
      if (!kms) return null;
      const key = await kms.unwrap(dec.decode(fromB64url(parts[1])));
      const out = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: fromB64url(parts[2]), additionalData: enc.encode(purpose) },
        await rawKey(key),
        fromB64url(parts[3]),
      );
      key.fill(0);
      return dec.decode(out);
    }
  } catch {
    return null;
  }
  return null;
}

/** True when the value should be sealed again: it is v1 and a KMS is now set. */
export const needsReseal = (sealed: string, kms?: Kms): boolean => Boolean(kms) && sealed.startsWith('v1.');

/** The fetch a Worker's mTLS certificate binding gives, or plain fetch in tests. */
export type Fetcher = { fetch: typeof fetch };

/** Each KMS call, body included, must finish well inside GitHub's ten second webhook wait. */
export const KMS_TIMEOUT_MS = 3000;

/**
 * OVHcloud KMS over its REST API, authenticated by the mTLS client certificate bound to the Worker.
 * base is `https://<region>.okms.ovh.net/api/<okmsId>`, keyId an AES service key with wrapKey and unwrapKey.
 */
export function okms(fetcher: Fetcher, base: string, keyId: string, timeoutMs = KMS_TIMEOUT_MS): Kms {
  const url = `${base.replace(/\/+$/, '')}/v1/servicekey/${encodeURIComponent(keyId)}/datakey`;
  const post = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
    // One signal covers the request and the body read, so a stalled KMS is a refusal, not a hang.
    const signal = AbortSignal.timeout(timeoutMs);
    const res = await fetcher.fetch(url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw new Error(`KMS answered ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  };
  const fromB64 = (s: unknown): Uint8Array => {
    if (typeof s !== 'string' || !s) throw new Error('KMS answer had no key');
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  };
  return {
    async dataKey() {
      const out = await post('', { name: 'versimo', size: 256 });
      if (typeof out.key !== 'string' || !out.key) throw new Error('KMS answer had no wrapped key');
      return { key: fromB64(out.plaintext), wrapped: out.key };
    },
    async unwrap(wrapped) {
      const out = await post('/decrypt', { key: wrapped });
      return fromB64(out.plaintext);
    },
  };
}
