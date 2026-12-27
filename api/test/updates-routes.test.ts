import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { sign } from '../src/session.js';
import { createUpdates } from '../src/updates.js';
import {
  expoHeaders,
  hashOf,
  keyPair,
  MemoryBucket,
  MemoryCache,
  ORIGIN,
  SlowBucket,
  parseMultipart,
  READ_KEY,
  updatesApp,
  verifySignature,
} from './updates-helpers.js';

const enc = (s: string) => new TextEncoder().encode(s);

/** An app with the module, one launch bundle and one image uploaded for version 1.0.0 on iOS. */
async function published(opts: Parameters<typeof updatesApp>[0] = {}) {
  const u = await updatesApp(opts);
  assert.equal((await u.deploy('POST', '/modules', { module: 'checkout', current: '1.0.0' })).status, 201);
  const launch = enc(`launch ${Date.now()}`);
  const image = enc(`image ${Date.now()}`);
  for (const bytes of [launch, image]) {
    assert.equal((await u.deploy('PUT', `/assets/${hashOf(bytes)}`, bytes, { 'content-type': 'application/octet-stream' })).status, 201);
  }
  const bundle = {
    version: '1.0.0',
    platform: 'ios',
    runtimeVersion: '1.0.0',
    launchAsset: { hash: hashOf(launch), key: 'index', contentType: 'application/javascript' },
    assets: [{ hash: hashOf(image), key: 'logo', contentType: 'image/png', fileExtension: '.png' }],
  };
  const res = await u.deploy('POST', '/bundles/checkout', bundle);
  assert.equal(res.status, 201);
  const manifest = (headers: Record<string, string> = {}) =>
    u.app(new Request(`${ORIGIN}/api/updates/${READ_KEY}/checkout`, { headers: expoHeaders(headers) }));
  return { ...u, launch, image, bundle, published: (await res.json()).bundle, manifest };
}

const assetBytes = (bucket: MemoryBucket) =>
  [...bucket.objects].filter(([k]) => k.includes('/assets/')).reduce((n, [, o]) => n + o.bytes.byteLength, 0);

describe('update deploy routes', () => {
  it('stores assets once by hash, reports missing ones and refuses bytes that do not match', async () => {
    const { deploy, bucket } = await updatesApp();
    const bytes = enc(`asset ${Date.now()}`);
    const other = hashOf(enc('never uploaded'));
    assert.deepEqual(await (await deploy('POST', '/assets/missing', { hashes: [hashOf(bytes), other] })).json(), {
      missing: [hashOf(bytes), other],
    });
    assert.equal((await deploy('PUT', `/assets/${hashOf(bytes)}`, bytes)).status, 201);
    assert.equal((await deploy('PUT', `/assets/${hashOf(bytes)}`, bytes)).status, 200);
    assert.equal([...bucket!.objects.keys()].filter((k) => k.includes('/assets/')).length, 1);
    assert.deepEqual(await (await deploy('POST', '/assets/missing', { hashes: [hashOf(bytes), other] })).json(), { missing: [other] });
    const wrong = await deploy('PUT', `/assets/${other}`, bytes);
    assert.equal(wrong.status, 400);
    assert.match((await wrong.json()).error, /do not match/);
    assert.equal((await deploy('POST', '/assets/missing', { hashes: ['not a hash'] })).status, 400);
  });

  it('refuses an asset past the size limit and a project past its storage quota', async () => {
    const { deploy, bucket } = await updatesApp({ maxAssetBytes: 8, maxProjectBytes: 12 });
    const big = enc('123456789');
    const large = await deploy('PUT', `/assets/${hashOf(big)}`, big);
    assert.equal(large.status, 413);
    assert.match((await large.json()).error, /at most 8 bytes/);
    const first = enc('abcdefgh');
    assert.equal((await deploy('PUT', `/assets/${hashOf(first)}`, first)).status, 201);
    const second = enc('ijklmn');
    const full = await deploy('PUT', `/assets/${hashOf(second)}`, second);
    assert.equal(full.status, 413);
    assert.match((await full.json()).error, /already stores 8 of its 12/);
    assert.equal([...bucket!.objects.keys()].filter((k) => k.includes('/assets/')).length, 1);
  });

  it('keeps parallel uploads inside the project quota', async () => {
    const bucket = new SlowBucket();
    const { deploy } = await updatesApp({ bucket, maxProjectBytes: 20 });
    const bodies = ['aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc', 'dddddddddd', 'eeeeeeeeee', 'ffffffffff'].map(enc);
    const statuses = await Promise.all(bodies.map(async (b) => (await deploy('PUT', `/assets/${hashOf(b)}`, b)).status));
    const stored = [...bucket.objects].filter(([k]) => k.includes('/assets/')).reduce((n, [, o]) => n + o.bytes.byteLength, 0);
    assert.ok(stored <= 20, `stored ${stored}`);
    assert.equal(statuses.filter((s) => s === 201).length * 10, stored);
    assert.ok(statuses.every((s) => s === 201 || s === 413));
    for (const b of bodies) await deploy('PUT', `/assets/${hashOf(b)}`, b);
    const settled = [...bucket.objects].filter(([k]) => k.includes('/assets/')).reduce((n, [, o]) => n + o.bytes.byteLength, 0);
    assert.equal(settled, 20);
  });

  it('counts what is stored, so an upload fits again once assets are gone', async () => {
    const { deploy, bucket } = await updatesApp({ maxProjectBytes: 20 });
    const [a, b, c] = ['aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc'].map(enc);
    for (const body of [a!, b!]) assert.equal((await deploy('PUT', `/assets/${hashOf(body)}`, body)).status, 201);
    assert.equal((await deploy('PUT', `/assets/${hashOf(c!)}`, c)).status, 413);
    const first = [...bucket!.objects.keys()].find((k) => k.endsWith(hashOf(a as Uint8Array)))!;
    await bucket!.delete(first);
    assert.equal((await deploy('PUT', `/assets/${hashOf(c!)}`, c)).status, 201);
    assert.equal([...bucket!.objects.keys()].filter((k) => k.includes('usage')).length, 0);
  });

  it('never passes the quota when two uploads carry the same time, and a retry then fits', async () => {
    const fixed = new Date('2026-12-01T00:00:00.000Z');
    let entering = 0;
    let done = 0;
    let releaseEnter!: () => void;
    let releaseDone!: () => void;
    const bothEntering = new Promise<void>((r) => (releaseEnter = r));
    const bothDone = new Promise<void>((r) => (releaseDone = r));
    class SameTimeBucket extends MemoryBucket {
      override async put(key: string, value: ArrayBuffer | string, options?: Parameters<MemoryBucket['put']>[2]) {
        entering += 1;
        if (entering === 2) releaseEnter();
        await bothEntering;
        const res = await super.put(key, value, options);
        const stored = this.objects.get(key);
        if (stored) stored.uploaded = fixed;
        done += 1;
        if (done === 2) releaseDone();
        await bothDone;
        return res;
      }
    }
    const bucket = new SameTimeBucket();
    const { deploy } = await updatesApp({ bucket, maxProjectBytes: 10 });
    const [a, b] = ['aaaaaaaaaa', 'bbbbbbbbbb'].map(enc);
    const replies = await Promise.all([
      deploy('PUT', `/assets/${hashOf(a!)}`, a),
      deploy('PUT', `/assets/${hashOf(b!)}`, b),
    ]);
    assert.deepEqual(
      replies.map((r) => r.status).sort((x, y) => x - y),
      [413, 413],
    );
    assert.equal(assetBytes(bucket), 0);
    assert.equal((await deploy('PUT', `/assets/${hashOf(a!)}`, a)).status, 201);
    assert.equal(assetBytes(bucket), 10);
  });

  it('refuses a late upload that shares its time with one already kept, whichever key sorts first', async () => {
    const fixed = new Date('2026-12-01T00:00:00.000Z');
    const files = ['aaaaaaaaaa', 'bbbbbbbbbb'].map(enc);
    for (const [first, second] of [files, [...files].reverse()] as [Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>][]) {
      let firstDone!: () => void;
      const kept = new Promise<void>((r) => (firstDone = r));
      let lists = 0;
      let bothListed!: () => void;
      const listed = new Promise<void>((r) => (bothListed = r));
      class StaggeredBucket extends MemoryBucket {
        override async list(options: { prefix: string; cursor?: string }) {
          const page = await super.list(options);
          lists += 1;
          if (lists === 2) bothListed();
          if (lists <= 2) await listed;
          return page;
        }

        override async put(key: string, value: ArrayBuffer | string, options?: Parameters<MemoryBucket['put']>[2]) {
          if (key.endsWith(`/${hashOf(second)}`)) await kept;
          const res = await super.put(key, value, options);
          this.objects.get(key)!.uploaded = fixed;
          return res;
        }
      }
      const bucket = new StaggeredBucket();
      const { deploy } = await updatesApp({ bucket, maxProjectBytes: 10 });
      const one = deploy('PUT', `/assets/${hashOf(first)}`, first).then((res) => {
        firstDone();
        return res;
      });
      const two = deploy('PUT', `/assets/${hashOf(second)}`, second);
      assert.equal((await one).status, 201);
      assert.equal((await two).status, 413);
      assert.equal(assetBytes(bucket), 10);
    }
  });

  it('does not let a second upload of the same hash delete an already stored asset', async () => {
    const a = enc('aaaaaaaaaa');
    const b = enc('bbbbbbbbbb');
    const hashA = hashOf(a);
    const hashB = hashOf(b);
    let clock = 1_700_000_000_000;
    let initialLists = 0;
    let putA = 0;
    let releaseInitial!: () => void;
    let releaseFirstADone!: () => void;
    let releaseBPut!: () => void;
    let releaseSecondADone!: () => void;
    const allListed = new Promise<void>((r) => (releaseInitial = r));
    const firstADone = new Promise<void>((r) => (releaseFirstADone = r));
    const bPutDone = new Promise<void>((r) => (releaseBPut = r));
    const secondADone = new Promise<void>((r) => (releaseSecondADone = r));
    class RaceBucket extends MemoryBucket {
      override async list(options: { prefix: string; cursor?: string }) {
        const page = await super.list(options);
        if (initialLists < 3 && !options.cursor) {
          initialLists += 1;
          if (initialLists === 3) releaseInitial();
          await allListed;
        }
        return page;
      }

      override async put(key: string, value: ArrayBuffer | string, options?: Parameters<MemoryBucket['put']>[2]) {
        const isA = key.endsWith(`/${hashA}`);
        const isB = key.endsWith(`/${hashB}`);
        if (isA) {
          putA += 1;
          if (putA === 2) await bPutDone;
        }
        if (isB) await firstADone;
        const res = await super.put(key, value, options);
        if (res) {
          clock += 10;
          const stored = this.objects.get(key);
          if (stored) stored.uploaded = new Date(clock);
        }
        if (isB) {
          releaseBPut();
          await secondADone;
        }
        return res;
      }
    }
    const bucket = new RaceBucket();
    const { deploy, project } = await updatesApp({ bucket, maxProjectBytes: 15 });
    // Either upload of A can reach the bucket first, so the order comes from which one is answered first.
    let answeredA = 0;
    const uploadA = () =>
      deploy('PUT', `/assets/${hashA}`, a).then((res) => {
        answeredA += 1;
        if (answeredA === 1) releaseFirstADone();
        else releaseSecondADone();
        return res;
      });
    const uploadB = () => deploy('PUT', `/assets/${hashB}`, b);
    const [r1, r2, r3] = await Promise.all([uploadA(), uploadA(), uploadB()]);
    assert.deepEqual([r1.status, r2.status].sort((x, y) => x - y), [200, 201]);
    assert.equal(r3.status, 413);
    assert.equal(bucket.objects.has(`updates/${project.id}/assets/${hashA}`), true);
    assert.equal(bucket.objects.has(`updates/${project.id}/assets/${hashB}`), false);
  });

  it('answers 409 for the second of two different bundles published for the same version at once', async () => {
    class SlowBundleBucket extends MemoryBucket {
      override async get(key: string) {
        const res = await super.get(key);
        await new Promise((r) => setTimeout(r, 20));
        return res;
      }

      override async put(key: string, value: ArrayBuffer | string, options?: Parameters<MemoryBucket['put']>[2]) {
        await new Promise((r) => setTimeout(r, 20));
        return super.put(key, value, options);
      }
    }
    const u = await updatesApp({ bucket: new SlowBundleBucket() });
    assert.equal((await u.deploy('POST', '/modules', { module: 'checkout', current: '1.0.0' })).status, 201);
    const one = enc('launch one');
    const two = enc('launch two');
    for (const bytes of [one, two]) {
      assert.equal((await u.deploy('PUT', `/assets/${hashOf(bytes)}`, bytes, { 'content-type': 'application/octet-stream' })).status, 201);
    }
    const base = { version: '1.0.0', platform: 'ios', runtimeVersion: '1.0.0', assets: [] };
    const first = { ...base, launchAsset: { hash: hashOf(one), key: 'index', contentType: 'application/javascript' } };
    const second = { ...base, launchAsset: { hash: hashOf(two), key: 'index', contentType: 'application/javascript' } };
    const [r1, r2] = await Promise.all([
      u.deploy('POST', '/bundles/checkout', first),
      u.deploy('POST', '/bundles/checkout', second),
    ]);
    assert.deepEqual([r1.status, r2.status].sort((x, y) => x - y), [201, 409]);
    const winner = r1.status === 201 ? first : second;
    const stored = JSON.parse(
      new TextDecoder().decode(u.bucket!.objects.get(`updates/${u.project.id}/bundles/checkout/1.0.0/ios/1.0.0.json`)!.bytes),
    );
    assert.equal(stored.launchAsset.hash, winner.launchAsset.hash);
  });

  it('answers 201 and 200 when the same bundle is published twice at once', async () => {
    class SlowBundleBucket extends MemoryBucket {
      override async get(key: string) {
        const res = await super.get(key);
        await new Promise((r) => setTimeout(r, 20));
        return res;
      }

      override async put(key: string, value: ArrayBuffer | string, options?: Parameters<MemoryBucket['put']>[2]) {
        await new Promise((r) => setTimeout(r, 20));
        return super.put(key, value, options);
      }
    }
    const u = await updatesApp({ bucket: new SlowBundleBucket() });
    assert.equal((await u.deploy('POST', '/modules', { module: 'checkout', current: '1.0.0' })).status, 201);
    const launch = enc('same launch');
    assert.equal((await u.deploy('PUT', `/assets/${hashOf(launch)}`, launch, { 'content-type': 'application/octet-stream' })).status, 201);
    const bundle = {
      version: '1.0.0',
      platform: 'ios',
      runtimeVersion: '1.0.0',
      launchAsset: { hash: hashOf(launch), key: 'index', contentType: 'application/javascript' },
      assets: [],
    };
    const [r1, r2] = await Promise.all([
      u.deploy('POST', '/bundles/checkout', bundle),
      u.deploy('POST', '/bundles/checkout', bundle),
    ]);
    assert.deepEqual([r1.status, r2.status].sort((x, y) => x - y), [200, 201]);
    assert.deepEqual((await r1.json()).bundle, (await r2.json()).bundle);
  });

  it('publishes a bundle with the deploy key attribution and answers the same bundle again with 200', async () => {
    const { deploy, bundle, published: first, bucket, project } = await published();
    assert.equal(first.module, 'checkout');
    assert.equal(first.runtimeVersion, '1.0.0');
    const again = await deploy('POST', '/bundles/checkout', bundle);
    assert.equal(again.status, 200);
    assert.deepEqual((await again.json()).bundle, first);
    const stored = JSON.parse(new TextDecoder().decode(bucket!.objects.get(`updates/${project.id}/bundles/checkout/1.0.0/ios/1.0.0.json`)!.bytes));
    assert.deepEqual(stored.publishedBy, { kind: 'deploy', userId: null, client: null });
  });

  it('names the CLI or MCP client that published, with the change fields', async () => {
    const { deploy, bundle, bucket, project } = await published();
    const res = await deploy('POST', '/bundles/checkout', { ...bundle, version: '1.1.0', reason: 'Fix', ticket: 'T-1' }, {
      'x-versimo-actor': 'mcp',
      'x-versimo-client': 'Claude-CLI-ab12cd',
    });
    assert.equal(res.status, 201);
    const stored = JSON.parse(new TextDecoder().decode(bucket!.objects.get(`updates/${project.id}/bundles/checkout/1.1.0/ios/1.0.0.json`)!.bytes));
    assert.deepEqual(stored.publishedBy, { kind: 'mcp', userId: null, client: 'Claude-CLI-ab12cd' });
    assert.deepEqual(stored.change, { reason: 'Fix', ticket: 'T-1' });
  });

  it('refuses a bundle without a runtime version, with assets not uploaded, for an unknown module or with other files', async () => {
    const { deploy, bundle } = await published();
    const { runtimeVersion: _r, ...noRuntime } = bundle;
    const refused = await deploy('POST', '/bundles/checkout', noRuntime);
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).error, /runtimeVersion is needed/);
    const ghost = hashOf(enc('ghost'));
    const absent = await deploy('POST', '/bundles/checkout', { ...bundle, version: '2.0.0', launchAsset: { ...bundle.launchAsset, hash: ghost } });
    assert.equal(absent.status, 400);
    assert.match((await absent.json()).error, new RegExp(ghost));
    assert.equal((await deploy('POST', '/bundles/nope', bundle)).status, 404);
    const clash = await deploy('POST', '/bundles/checkout', { ...bundle, assets: [] });
    assert.equal(clash.status, 409);
    assert.equal((await deploy('POST', '/bundles/checkout', { ...bundle, platform: 'web' })).status, 400);
  });

  it('needs the deploy key, and answers 503 until the bucket is set up', async () => {
    const { app } = await updatesApp();
    const noKey = await app(new Request(`${ORIGIN}/api/deploy/assets/missing`, { method: 'POST', body: '{"hashes":[]}' }));
    assert.equal(noKey.status, 401);
    const bare = await updatesApp({ bucket: null });
    const res = await bare.deploy('POST', '/assets/missing', { hashes: [] });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'Updates are not set up');
  });
});

describe('update manifest and asset routes', () => {
  it('refuses a check without a runtime version or a known platform', async () => {
    const { manifest } = await published();
    const res = await manifest({ 'expo-runtime-version': '' });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /expo-runtime-version/);
    assert.equal((await manifest({ 'expo-platform': 'web' })).status, 400);
    assert.equal((await manifest({ accept: 'text/html' })).status, 406);
    assert.equal((await manifest({ 'expo-protocol-version': '2' })).status, 406);
  });

  it('hides unknown read keys and modules behind the same 404', async () => {
    const { app } = await published();
    for (const path of [`/api/updates/vrk_${'x'.repeat(40)}/checkout`, `/api/updates/${READ_KEY}/other`, `/api/updates/nokey/checkout`]) {
      assert.equal((await app(new Request(ORIGIN + path, { headers: expoHeaders() }))).status, 404, path);
    }
  });

  it('answers a JSON only client with the manifest, and 406 when there is nothing to send', async () => {
    const { manifest } = await published();
    const res = await manifest({ accept: 'application/expo+json' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/expo+json');
    const body = await res.json();
    assert.equal(body.runtimeVersion, '1.0.0');
    assert.equal((await manifest({ accept: 'application/expo+json', 'expo-runtime-version': '9.9.9' })).status, 406);
  });

  it('sends a signed noUpdateAvailable directive when the app already runs the update', async () => {
    const { publicKey, privateKey } = keyPair();
    const { manifest } = await published({ signingKey: privateKey });
    const first = await manifest({ 'expo-expect-signature': 'sig, keyid="main", alg="rsa-v1_5-sha256"' });
    const [part] = parseMultipart(first.headers.get('content-type'), await first.text());
    const id = JSON.parse(part!.body).id as string;
    const res = await manifest({ 'expo-current-update-id': id, 'expo-expect-signature': 'sig, keyid="main", alg="rsa-v1_5-sha256"' });
    const parts = parseMultipart(res.headers.get('content-type'), await res.text());
    assert.deepEqual(parts.map((p) => p.name), ['directive']);
    assert.deepEqual(JSON.parse(parts[0]!.body), { type: 'noUpdateAvailable' });
    assert.ok(verifySignature(publicKey, parts[0]!.headers['expo-signature'], parts[0]!.body));
  });

  it('refuses a signature asked for a keyid other than main', async () => {
    const { privateKey } = keyPair();
    const { manifest } = await published({ signingKey: privateKey });
    const res = await manifest({ 'expo-expect-signature': 'sig, keyid="root", alg="rsa-v1_5-sha256"' });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /keyid main, not root/);
    assert.equal((await manifest({ 'expo-expect-signature': 'sig, alg="rsa-v1_5-sha256"' })).status, 200);
  });

  it('keeps the update id of users on current through a draft and rollout steps of next', async () => {
    const { manifest, deploy } = await published();
    const idOf = async () => {
      const res = await manifest();
      return JSON.parse(parseMultipart(res.headers.get('content-type'), await res.text())[0]!.body).id as string;
    };
    const before = await idOf();
    assert.equal((await deploy('POST', '/modules/checkout/draft', { version: '1.1.0' })).status, 200);
    assert.equal((await deploy('POST', '/modules/checkout/rollout', { rollout: 20 })).status, 200);
    assert.equal(await idOf(), before);
  });

  it('answers 204 for protocol 0 with nothing to send, and 503 when a signature is asked with no key', async () => {
    const { manifest } = await published();
    const empty = await manifest({ 'expo-protocol-version': '0', 'expo-runtime-version': '2.0.0' });
    assert.equal(empty.status, 204);
    assert.equal(empty.headers.get('content-type'), null);
    assert.equal((await manifest({ 'expo-expect-signature': 'sig, keyid="main", alg="rsa-v1_5-sha256"' })).status, 503);
  });

  it('serves immutable assets with a strong ETag, 304 on a match and from the edge cache after the first read', async () => {
    const cache = new MemoryCache();
    const { app, image, bucket } = await published({ cache });
    const url = `${ORIGIN}/api/update-assets/${READ_KEY}/${hashOf(image)}`;
    const res = await app(new Request(url));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('etag'), `"${hashOf(image)}"`);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), image);
    const gets = bucket!.gets;
    const cached = await app(new Request(url));
    assert.deepEqual(new Uint8Array(await cached.arrayBuffer()), image);
    assert.equal(bucket!.gets, gets);
    assert.equal((await app(new Request(url, { headers: { 'if-none-match': `"${hashOf(image)}"` } }))).status, 304);
    assert.equal((await app(new Request(`${ORIGIN}/api/update-assets/${READ_KEY}/${hashOf(enc('none'))}`))).status, 404);
  });

  it('answers 404 for a missing asset and 503 with no bucket, even with a matching ETag', async () => {
    const { app, image, bucket } = await published();
    const missing = hashOf(enc('never-uploaded'));
    assert.equal(
      (await app(new Request(`${ORIGIN}/api/update-assets/${READ_KEY}/${missing}`, { headers: { 'if-none-match': `"${missing}"` } }))).status,
      404,
    );
    assert.equal(
      (await app(new Request(`${ORIGIN}/api/update-assets/${READ_KEY}/${missing}`, { headers: { 'if-none-match': `W/"${missing}"` } }))).status,
      404,
    );

    const gets = bucket!.gets;
    const hit = await app(
      new Request(`${ORIGIN}/api/update-assets/${READ_KEY}/${hashOf(image)}`, { headers: { 'if-none-match': `"${hashOf(image)}"` } }),
    );
    assert.equal(hit.status, 304);
    assert.equal(bucket!.gets, gets);

    const bare = await updatesApp({ bucket: null });
    const noBucket = await bare.app(
      new Request(`${ORIGIN}/api/update-assets/${READ_KEY}/${missing}`, { headers: { 'if-none-match': `"${missing}"` } }),
    );
    assert.equal(noBucket.status, 503);
    assert.equal((await noBucket.json()).error, 'Updates are not set up');
  });

  it('serves an uploaded html or svg asset sandboxed, never as a page', async () => {
    const { app, deploy } = await updatesApp();
    for (const [type, text] of [
      ['text/html', '<script>fetch("/api/me")</script>'],
      ['image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
    ] as const) {
      const bytes = enc(`${text} ${type}`);
      assert.equal((await deploy('PUT', `/assets/${hashOf(bytes)}`, bytes, { 'content-type': type })).status, 201);
      const res = await app(new Request(`${ORIGIN}/api/update-assets/${READ_KEY}/${hashOf(bytes)}`));
      assert.equal(res.headers.get('content-type'), 'application/octet-stream', type);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.match(res.headers.get('content-security-policy') ?? '', /sandbox/);
    }
  });

  it('keeps each project to its own assets', async () => {
    const { image, bucket, project } = await published();
    const other = createUpdates({ bucket });
    const mine = await (await other.missingAssets(project.id, { hashes: [hashOf(image)] })).json();
    const theirs = await (await other.missingAssets(`${project.id}-other`, { hashes: [hashOf(image)] })).json();
    assert.deepEqual(mine, { missing: [] });
    assert.deepEqual(theirs, { missing: [hashOf(image)] });
  });
});

describe('deleting project updates', () => {
  it('deletes every bundle and asset of one project across pages and leaves others', async () => {
    const bucket = new MemoryBucket();
    const updates = createUpdates({ bucket });
    const mine = '11111111-1111-4111-8111-111111111111';
    const other = '22222222-2222-4222-8222-222222222222';
    for (let i = 0; i < 5; i++) await bucket.put(`updates/${mine}/assets/${'a'.repeat(43)}${i}`, 'x');
    await bucket.put(`updates/${mine}/bundles/checkout/1.0.0/ios/1.0.0.json`, '{}');
    await bucket.put(`updates/${other}/assets/${'b'.repeat(43)}`, 'x');
    await bucket.put(`updates/${other}/bundles/checkout/1.0.0/ios/1.0.0.json`, '{}');
    await updates.deleteProject(mine);
    assert.deepEqual(
      [...bucket.objects.keys()]
        .filter((key) => key.startsWith(`updates/${mine}/`)),
      [],
    );
    assert.equal([...bucket.objects.keys()].filter((key) => key.startsWith(`updates/${other}/`)).length, 2);
  });

  it('deletes the project and its update bundles and assets in the bucket', async () => {
    const u = await published();
    const other = await u.store.createProject(u.ownerId, 'Other');
    await u.bucket!.put(`updates/${other.id}/assets/${'c'.repeat(43)}`, 'x');
    const token = await sign({ uid: u.ownerId, name: 'Owner', email: null }, 's'.repeat(40), 3600);
    const res = await u.app(
      new Request(`${ORIGIN}/api/projects/${u.project.id}`, {
        method: 'DELETE',
        headers: { cookie: `versimo_session=${token}`, origin: ORIGIN, 'content-type': 'application/json' },
      }),
    );
    assert.equal(res.status, 204);
    assert.equal([...u.bucket!.objects.keys()].filter((key) => key.startsWith(`updates/${u.project.id}/`)).length, 0);
    assert.equal(u.bucket!.objects.has(`updates/${other.id}/assets/${'c'.repeat(43)}`), true);
  });

  it('stops project keys before deleting update files', async () => {
    const u = await published();
    let seenRead: number | null = null;
    let seenDeploy: number | null = null;
    const realDelete = u.bucket!.delete.bind(u.bucket);
    u.bucket!.delete = async (key: string) => {
      if (seenRead === null) {
        seenRead = (await u.app(new Request(`${ORIGIN}/api/records/${READ_KEY}/checkout.json`))).status;
        seenDeploy = (await u.deploy('POST', '/assets/missing', { hashes: [] })).status;
      }
      return realDelete(key);
    };
    const token = await sign({ uid: u.ownerId, name: 'Owner', email: null }, 's'.repeat(40), 3600);
    const res = await u.app(
      new Request(`${ORIGIN}/api/projects/${u.project.id}`, {
        method: 'DELETE',
        headers: { cookie: `versimo_session=${token}`, origin: ORIGIN, 'content-type': 'application/json' },
      }),
    );
    assert.equal(res.status, 204);
    assert.equal(seenRead, 404);
    assert.equal(seenDeploy, 401);
  });

  it('finishes on a retry when the bucket or the database fails part way', async () => {
    const u = await published();
    const left = () => [...u.bucket!.objects.keys()].filter((key) => key.startsWith(`updates/${u.project.id}/`)).length;
    const token = await sign({ uid: u.ownerId, name: 'Owner', email: null }, 's'.repeat(40), 3600);
    const remove = () =>
      u.app(
        new Request(`${ORIGIN}/api/projects/${u.project.id}`, {
          method: 'DELETE',
          headers: { cookie: `versimo_session=${token}`, origin: ORIGIN, 'content-type': 'application/json' },
        }),
      );
    const realDelete = u.bucket!.delete.bind(u.bucket);
    u.bucket!.delete = async () => {
      throw new Error('r2 down');
    };
    assert.equal((await remove()).status, 500);
    assert.ok(left() > 0);
    assert.ok(await u.store.getProject(u.ownerId, u.project.id));
    assert.equal((await u.app(new Request(`${ORIGIN}/api/records/${READ_KEY}/checkout.json`))).status, 404);
    assert.equal((await u.deploy('POST', '/assets/missing', { hashes: [] })).status, 401);

    u.bucket!.delete = realDelete;
    const realRow = u.store.deleteProject.bind(u.store);
    u.store.deleteProject = async () => {
      throw new Error('db down');
    };
    assert.equal((await remove()).status, 500);
    assert.ok(await u.store.getProject(u.ownerId, u.project.id));

    u.store.deleteProject = realRow;
    assert.equal((await remove()).status, 204);
    assert.equal(left(), 0);
    assert.equal(await u.store.getProject(u.ownerId, u.project.id), null);
  });
});
