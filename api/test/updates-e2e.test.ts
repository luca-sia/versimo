import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { bucketFor } from '../../src/bucket.js';
import {
  DEPLOY_KEY,
  expoHeaders,
  keyPair,
  parseMultipart,
  READ_KEY,
  serve,
  updatesApp,
  verifySignature,
  writeExpoExport,
} from './updates-helpers.js';

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
const SIGNED = 'sig, keyid="main", alg="rsa-v1_5-sha256"';
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('base64url');

interface Asset {
  hash: string;
  key: string;
  contentType: string;
  fileExtension?: string;
  url: string;
}
interface Manifest {
  id: string;
  createdAt: string;
  runtimeVersion: string;
  launchAsset: Asset;
  assets: Asset[];
  metadata: Record<string, string>;
  extra: Record<string, unknown>;
}

describe('update server end to end, CLI publish to expo client', () => {
  let u: Awaited<ReturnType<typeof updatesApp>>;
  let base: string;
  let server: Server;
  const keys = keyPair();
  const exports: Record<string, Awaited<ReturnType<typeof writeExpoExport>>> = {};

  const cli = async (...args: string[]) => {
    try {
      const { stdout } = await run(process.execPath, ['--import', 'tsx', CLI, ...args], {
        env: { ...process.env, VERSIMO_DEPLOY_KEY: DEPLOY_KEY, VERSIMO_BASE: base },
      });
      return { code: 0, stdout, stderr: '' };
    } catch (error) {
      const e = error as { code: number; stdout: string; stderr: string };
      return { code: e.code, stdout: e.stdout, stderr: e.stderr };
    }
  };
  const ok = async (...args: string[]) => {
    const r = await cli(...args);
    assert.equal(r.code, 0, r.stderr);
    return r.stdout;
  };

  const check = async (headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}/api/updates/${READ_KEY}/checkout`, { headers: expoHeaders({ 'expo-expect-signature': SIGNED, ...headers }) });
    return { res, text: await res.text() };
  };
  const manifestFor = async (headers: Record<string, string> = {}) => {
    const { res, text } = await check(headers);
    assert.equal(res.status, 200, text);
    const parts = parseMultipart(res.headers.get('content-type'), text);
    const part = parts.find((p) => p.name === 'manifest');
    assert.ok(part, 'a manifest part');
    assert.ok(verifySignature(keys.publicKey, part.headers['expo-signature'], part.body), 'the manifest signature verifies');
    return { manifest: JSON.parse(part.body) as Manifest, res, parts };
  };
  const users = (count: number, share: number) => {
    const into: string[] = [];
    const out: string[] = [];
    for (let i = 0; into.length < count || out.length < count; i += 1) {
      const id = `user-${i}`;
      (bucketFor('checkout', id) < share ? into : out).push(id);
    }
    return { into: into.slice(0, count), out: out.slice(0, count) };
  };

  before(async () => {
    u = await updatesApp({ signingKey: keys.privateKey });
    ({ base, server } = await serve(u.app));
    exports.v1 = await writeExpoExport(`one ${Date.now()}`);
    exports.v2 = await writeExpoExport(`two ${Date.now()}`);
  });
  after(() => server.close());

  it('creates the module and publishes the first bundle from an expo export with the CLI', async () => {
    await ok('create', 'checkout', '1.0.0');
    const out = await ok('publish-bundle', 'checkout', '1.0.0', '--platform', 'ios', '--runtime-version', '1.0.0', '--dir', exports.v1!.dir, '--reason', 'First');
    const result = JSON.parse(out);
    assert.equal(result.uploaded, 3);
    assert.equal(result.reused, 0);
    assert.equal(result.bundle.version, '1.0.0');
  });

  it('serves a signed multipart manifest in the expo protocol v1 shape', async () => {
    const { manifest, res, parts } = await manifestFor();
    assert.equal(res.headers.get('expo-protocol-version'), '1');
    assert.equal(res.headers.get('expo-sfv-version'), '0');
    assert.equal(res.headers.get('cache-control'), 'private, max-age=0');
    assert.match(res.headers.get('content-type') ?? '', /^multipart\/mixed; boundary=/);
    assert.deepEqual(parts.map((p) => p.name), ['manifest', 'extensions']);
    assert.match(manifest.id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.ok(!Number.isNaN(Date.parse(manifest.createdAt)));
    assert.equal(manifest.runtimeVersion, '1.0.0');
    assert.equal(manifest.launchAsset.contentType, 'application/javascript');
    assert.equal(manifest.launchAsset.hash, sha(exports.v1!.bundle));
    assert.deepEqual(manifest.assets.map((a) => a.fileExtension).sort(), ['.png', '.ttf']);
  });

  it('serves every asset at its url with bytes that match the manifest hash', async () => {
    const { manifest } = await manifestFor();
    for (const asset of [manifest.launchAsset, ...manifest.assets]) {
      const res = await fetch(asset.url);
      assert.equal(res.status, 200, asset.url);
      assert.equal(sha(new Uint8Array(await res.arrayBuffer())), asset.hash);
    }
  });

  it('answers a repeat check with 304 through a strong ETag', async () => {
    const { res } = await manifestFor();
    const etag = res.headers.get('etag');
    assert.match(etag ?? '', /^"[0-9a-f]{64}"$/);
    const again = await check({ 'if-none-match': etag! });
    assert.equal(again.res.status, 304);
  });

  it('tells an app already on the update that there is nothing new', async () => {
    const { manifest } = await manifestFor();
    const { res, text } = await check({ 'expo-current-update-id': manifest.id });
    const parts = parseMultipart(res.headers.get('content-type'), text);
    assert.deepEqual(JSON.parse(parts[0]!.body), { type: 'noUpdateAvailable' });
  });

  it('sends nothing to an app on another runtime version', async () => {
    const { res, text } = await check({ 'expo-runtime-version': '2.0.0' });
    const parts = parseMultipart(res.headers.get('content-type'), text);
    assert.deepEqual(JSON.parse(parts[0]!.body), { type: 'noUpdateAvailable' });
  });

  it('refuses a publish without a runtime version before anything is uploaded', async () => {
    const puts = u.bucket!.puts;
    const r = await cli('publish-bundle', 'checkout', '1.0.1', '--platform', 'ios', '--dir', exports.v2!.dir);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /runtime-version/);
    assert.equal(u.bucket!.puts, puts);
  });

  it('refuses a check that sends no runtime version', async () => {
    const res = await fetch(`${base}/api/updates/${READ_KEY}/checkout`, { headers: expoHeaders({ 'expo-runtime-version': '' }) });
    assert.equal(res.status, 400);
  });

  it('reuses assets a later bundle shares and uploads only the new ones', async () => {
    await ok('draft', 'checkout', '1.1.0');
    const result = JSON.parse(await ok('publish-bundle', 'checkout', '1.1.0', '--platform', 'ios', '--runtime-version', '1.0.0', '--dir', exports.v2!.dir));
    assert.equal(result.uploaded, 3);
    const same = JSON.parse(await ok('publish-bundle', 'checkout', '1.1.0', '--platform', 'ios', '--runtime-version', '1.0.0', '--dir', exports.v2!.dir));
    assert.equal(same.uploaded, 0);
    assert.equal(same.reused, 3);
  });

  it('sends next only to users in the next share, with the same bucketing rule as the runtime', async () => {
    await ok('rollout', 'checkout', '30');
    const { into, out } = users(5, 30);
    for (const id of into) {
      const { manifest } = await manifestFor({ 'versimo-user-id': id });
      assert.equal(manifest.launchAsset.hash, sha(exports.v2!.bundle), id);
    }
    for (const id of out) {
      const { manifest } = await manifestFor({ 'versimo-user-id': id });
      assert.equal(manifest.launchAsset.hash, sha(exports.v1!.bundle), id);
    }
    const { manifest } = await manifestFor({ 'eas-client-id': into[0]! });
    assert.equal(manifest.launchAsset.hash, sha(exports.v2!.bundle));
  });

  it('keeps an anonymous app on current while next rolls out', async () => {
    const { manifest } = await manifestFor();
    assert.equal(manifest.launchAsset.hash, sha(exports.v1!.bundle));
  });

  it('sends everyone the promoted version', async () => {
    await ok('promote', 'checkout');
    const { out } = users(3, 30);
    for (const id of out) {
      const { manifest } = await manifestFor({ 'versimo-user-id': id });
      assert.equal(manifest.launchAsset.hash, sha(exports.v2!.bundle));
    }
  });

  it('rolls back as a record switch that apps see as a new update, with no new upload', async () => {
    const { manifest: before } = await manifestFor();
    const { manifest: first } = await manifestFor({ 'versimo-user-id': 'user-0' });
    const puts = u.bucket!.puts;
    await ok('rollback', 'checkout');
    const { manifest: rolled } = await manifestFor({ 'expo-current-update-id': before.id });
    assert.equal(rolled.launchAsset.hash, sha(exports.v1!.bundle));
    assert.notEqual(rolled.id, before.id);
    assert.notEqual(rolled.id, first.id);
    assert.ok(Date.parse(rolled.createdAt) >= Date.parse(before.createdAt));
    assert.equal(u.bucket!.puts, puts);
  });

  it('records each bundle publish with the CLI as the publisher', async () => {
    const stored = [...u.bucket!.objects.entries()].filter(([k]) => k.includes('/bundles/checkout/'));
    assert.equal(stored.length, 2);
    for (const [, v] of stored) {
      assert.equal(JSON.parse(new TextDecoder().decode(v.bytes)).publishedBy.kind, 'cli');
    }
  });
});
