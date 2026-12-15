import assert from 'node:assert/strict';
import { test } from 'node:test';

import { needsReseal, okms, seal, unseal, type Kms } from '../src/seal.js';
import { kmsFrom } from '../src/worker.js';

const SECRET = 'a'.repeat(40);

/** A KMS in memory: it wraps data keys with its own AES key, like the real one does on hardware. */
function fakeKms(): Kms & { calls: string[] } {
  const master = crypto.getRandomValues(new Uint8Array(32));
  const calls: string[] = [];
  const key = () => crypto.subtle.importKey('raw', master, 'AES-GCM', false, ['encrypt', 'decrypt']);
  return {
    calls,
    async dataKey() {
      calls.push('dataKey');
      const plain = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const out = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(), plain));
      return { key: plain.slice(), wrapped: btoa(String.fromCharCode(...iv, ...out)) };
    },
    async unwrap(wrapped) {
      calls.push('unwrap');
      const raw = Uint8Array.from(atob(wrapped), (c) => c.charCodeAt(0));
      const out = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, await key(), raw.slice(12));
      return new Uint8Array(out);
    },
  };
}

test('without a KMS, values are sealed v1 as before', async () => {
  const sealed = await seal('phx_secret', SECRET, 'posthog-key');
  assert.match(sealed, /^v1\./);
  assert.equal(await unseal(sealed, SECRET, 'posthog-key'), 'phx_secret');
});

test('with a KMS, values are sealed v2 and only open through the KMS', async () => {
  const kms = fakeKms();
  const sealed = await seal('sk-ant-secret', SECRET, 'anthropic-key', kms);
  assert.match(sealed, /^v2\.[^.]+\.[^.]+\.[^.]+$/);
  assert.ok(!sealed.includes('sk-ant'));
  assert.equal(await unseal(sealed, SECRET, 'anthropic-key', kms), 'sk-ant-secret');
  assert.deepEqual(kms.calls, ['dataKey', 'unwrap']);
  assert.equal(await unseal(sealed, SECRET, 'anthropic-key'), null, 'no KMS, no value');
  assert.equal(await unseal(sealed, SECRET, 'anthropic-key', fakeKms()), null, 'another KMS key cannot open it');
});

test('a v2 value cannot be read under another purpose', async () => {
  const kms = fakeKms();
  const sealed = await seal('sk-ant-secret', SECRET, 'anthropic-key', kms);
  assert.equal(await unseal(sealed, SECRET, 'posthog-key', kms), null);
});

test('v1 values still open once the KMS is switched on, and are marked for resealing', async () => {
  const kms = fakeKms();
  const old = await seal('phx_secret', SECRET, 'posthog-key');
  assert.equal(await unseal(old, SECRET, 'posthog-key', kms), 'phx_secret');
  assert.equal(needsReseal(old, kms), true);
  assert.equal(needsReseal(old), false);
  assert.equal(needsReseal(await seal('x', SECRET, 'p', kms), kms), false);
});

test('a refused or broken KMS answer gives null, never a wrong value', async () => {
  const kms = fakeKms();
  const sealed = await seal('sk-ant-secret', SECRET, 'anthropic-key', kms);
  const refusing: Kms = { dataKey: kms.dataKey, unwrap: async () => { throw new Error('KMS answered 403'); } };
  assert.equal(await unseal(sealed, SECRET, 'anthropic-key', refusing), null);
  assert.equal(await unseal('v2.bad', SECRET, 'anthropic-key', kms), null);
  assert.equal(await unseal('v3.a.b.c', SECRET, 'anthropic-key', kms), null);
});

test('okms calls the OVHcloud data key routes through the mTLS fetcher', async () => {
  const seen: Array<{ url: string; body: unknown }> = [];
  const plain = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...plain));
  const fetcher = {
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, body: JSON.parse(String(init?.body)) });
      return Response.json(url.endsWith('/decrypt') ? { plaintext: b64 } : { key: 'wrapped+/=', plaintext: b64 });
    }) as typeof fetch,
  };
  const kms = okms(fetcher, 'https://eu-west-par.okms.ovh.net/api/abc/', 'key-1');
  const sealed = await seal('hello', SECRET, 'p', kms);
  assert.equal(await unseal(sealed, SECRET, 'p', kms), 'hello');
  assert.deepEqual(seen, [
    { url: 'https://eu-west-par.okms.ovh.net/api/abc/v1/servicekey/key-1/datakey', body: { name: 'versimo', size: 256 } },
    { url: 'https://eu-west-par.okms.ovh.net/api/abc/v1/servicekey/key-1/datakey/decrypt', body: { key: 'wrapped+/=' } },
  ]);
});

test('okms throws on an error status, so sealing never stores a value it cannot open', async () => {
  const fetcher = { fetch: (async () => new Response('no', { status: 401 })) as typeof fetch };
  await assert.rejects(seal('x', SECRET, 'p', okms(fetcher, 'https://k/api/a', 'k')), /KMS answered 401/);
});

test('the Worker uses the KMS only when the binding, URL and key id are all set', () => {
  const OKMS = { fetch: (async () => new Response()) as typeof fetch };
  assert.equal(kmsFrom({}), undefined);
  assert.equal(kmsFrom({ OKMS, OKMS_URL: 'https://k/api/a' }), undefined);
  assert.ok(kmsFrom({ OKMS, OKMS_URL: 'https://k/api/a', OKMS_KEY_ID: 'k' }));
});

test('a stalled KMS times out and the value reads as unreadable', async () => {
  const kms = fakeKmsForTimeout();
  const sealed = await seal('sk-ant-secret', SECRET, 'anthropic-key', kms.good);
  // AbortSignal.timeout does not hold Node's event loop open, so keep it alive for the test.
  const keep = setTimeout(() => undefined, 2000);
  const started = Date.now();
  assert.equal(await unseal(sealed, SECRET, 'anthropic-key', kms.stalled), null);
  assert.ok(Date.now() - started < 1000);
  clearTimeout(keep);
});

function fakeKmsForTimeout() {
  const plain = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...plain));
  const good = okms(
    { fetch: (async () => Response.json({ key: 'w', plaintext: b64 })) as typeof fetch },
    'https://k/api/a',
    'k',
  );
  const stalled = okms(
    {
      fetch: ((_: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })) as typeof fetch,
    },
    'https://k/api/a',
    'k',
    50,
  );
  return { good, stalled };
}
