import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import type { ModuleRecord } from '../../src/index.js';
import {
  base64url,
  candidates,
  expectedKeyId,
  isRuntimeVersion,
  multipart,
  negotiate,
  signBody,
  stableUuid,
} from '../src/updates.js';
import { hashOf, keyPair, parseMultipart, verifySignature } from './updates-helpers.js';

const vectors = JSON.parse(await readFile(new URL('../../spec/vectors.json', import.meta.url), 'utf8')) as {
  resolve: Array<{ name: string; record: ModuleRecord; userId: string | null; expected: { version: string } }>;
};

const record = (over: Partial<ModuleRecord> = {}): ModuleRecord => ({
  module: 'checkout',
  last: '1.0.0',
  current: '1.1.0',
  next: '1.2.0',
  rollout: 100,
  healthy: true,
  updatedAt: new Date().toISOString(),
  ...over,
});

describe('update hashes and ids', () => {
  it('writes base64url SHA-256 the same way as node crypto', async () => {
    const bytes = new TextEncoder().encode(`bundle ${Date.now()}`);
    assert.equal(base64url(await crypto.subtle.digest('SHA-256', bytes)), hashOf(bytes));
  });

  it('gives the same name based UUID for the same parts and another for other parts', async () => {
    const a = await stableUuid('checkout', '1.2.0', 'ios');
    assert.equal(a, await stableUuid('checkout', '1.2.0', 'ios'));
    assert.notEqual(a, await stableUuid('checkout', '1.2.0', 'android'));
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('takes printable runtime versions and refuses empty, spaced or long ones', () => {
    assert.ok(isRuntimeVersion('1.0.0'));
    assert.ok(isRuntimeVersion('exposdk:52.0.0'));
    for (const bad of ['', ' ', '1 0', 'x'.repeat(256), undefined, 1]) assert.equal(isRuntimeVersion(bad), false);
  });
});

describe('versions to try for a user', () => {
  it('follows the Versimo resolve vectors for the first choice', () => {
    for (const v of vectors.resolve) {
      assert.equal(candidates(v.record, v.userId)[0], v.expected.version, v.name);
    }
  });

  it('falls back from next to current to last', () => {
    assert.deepEqual(candidates(record(), 'user-1'), ['1.2.0', '1.1.0', '1.0.0']);
  });

  it('sends people outside the share to current, then last', () => {
    assert.deepEqual(candidates(record({ rollout: 0 }), 'user-1'), ['1.1.0', '1.0.0']);
    assert.deepEqual(candidates(record(), null), ['1.1.0', '1.0.0']);
  });

  it('serves only last while current is unhealthy', () => {
    assert.deepEqual(candidates(record({ healthy: false }), 'user-1'), ['1.0.0']);
    assert.deepEqual(candidates(record({ healthy: false, last: null }), 'user-1'), ['1.1.0']);
  });
});

describe('expected signature keyid', () => {
  it('reads the keyid an app asks for, and null when it names none', () => {
    assert.equal(expectedKeyId('sig, keyid="main", alg="rsa-v1_5-sha256"'), 'main');
    assert.equal(expectedKeyId('sig,keyid="root"'), 'root');
    assert.equal(expectedKeyId('sig, alg="rsa-v1_5-sha256"'), null);
    assert.equal(expectedKeyId('sig, notkeyid="x"'), null);
  });
});

describe('accept negotiation', () => {
  it('prefers multipart when the client accepts both', () => {
    assert.equal(negotiate('application/expo+json;q=0.9, application/json;q=0.8, multipart/mixed'), 'multipart');
    assert.equal(negotiate('multipart/mixed,application/expo+json,application/json'), 'multipart');
    assert.equal(negotiate(null), 'multipart');
  });

  it('honours q values and picks JSON when it is all that is accepted', () => {
    assert.equal(negotiate('multipart/mixed;q=0.1, application/expo+json'), 'json');
    assert.equal(negotiate('application/json'), 'json');
  });

  it('gives nothing for types it does not serve or q=0', () => {
    assert.equal(negotiate('text/html'), null);
    assert.equal(negotiate('multipart/mixed;q=0'), null);
  });
});

describe('multipart body', () => {
  it('frames each part with CRLF, a form-data name and the signature header', async () => {
    const out = await multipart([
      { name: 'manifest', body: '{"id":"x"}', signature: 'sig="abc", keyid="main"' },
      { name: 'extensions', body: '{"assetRequestHeaders":{}}' },
    ]);
    const parts = parseMultipart(out.contentType, out.body);
    assert.deepEqual(
      parts.map((p) => [p.name, p.body]),
      [
        ['manifest', '{"id":"x"}'],
        ['extensions', '{"assetRequestHeaders":{}}'],
      ],
    );
    assert.equal(parts[0]!.headers['expo-signature'], 'sig="abc", keyid="main"');
    assert.equal(parts[0]!.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(parts[1]!.headers['expo-signature'], undefined);
  });

  it('gives the same bytes for the same parts so the ETag is stable', async () => {
    const parts = [{ name: 'directive', body: '{"type":"noUpdateAvailable"}' }];
    assert.deepEqual(await multipart(parts), await multipart(parts));
    assert.notEqual((await multipart(parts)).contentType, (await multipart([{ name: 'directive', body: '{}' }])).contentType);
  });
});

describe('code signing', () => {
  const { publicKey, privateKey } = keyPair();

  it('signs with RSA SHA-256 so the public key verifies it', async () => {
    const body = JSON.stringify({ id: crypto.randomUUID(), createdAt: new Date().toISOString() });
    const signature = await signBody(privateKey, body);
    assert.match(signature, /^sig="[A-Za-z0-9+/=]+", keyid="main"$/);
    assert.ok(verifySignature(publicKey, signature, body));
  });

  it('does not verify a changed body or another key', async () => {
    const body = '{"type":"noUpdateAvailable"}';
    const signature = await signBody(privateKey, body);
    assert.equal(verifySignature(publicKey, signature, `${body} `), false);
    assert.equal(verifySignature(keyPair().publicKey, signature, body), false);
  });
});
