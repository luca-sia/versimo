import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { contentTypeFor, hashBytes, readExport } from '../src/bundle.js';
import { runCommand, type CommandContext } from '../src/commands.js';
import { createDeployClient, type DeployClient } from '../src/deploy.js';
import { VersimoError } from '../src/types.js';

const enc = (s: string) => new TextEncoder().encode(s);
const base64url = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('base64url');

function exportFiles(stamp = String(Date.now())) {
  const files: Record<string, Uint8Array<ArrayBuffer>> = {
    'dist/_expo/static/js/ios/index-1.hbc': enc(`ios ${stamp}`),
    'dist/_expo/static/js/android/index-2.hbc': enc(`android ${stamp}`),
    'dist/assets/aa11': enc(`png ${stamp}`),
    'dist/assets/bb22': enc(`ttf ${stamp}`),
  };
  files['dist/metadata.json'] = enc(
    JSON.stringify({
      version: 0,
      bundler: 'metro',
      fileMetadata: {
        ios: { bundle: '_expo/static/js/ios/index-1.hbc', assets: [{ path: 'assets/aa11', ext: 'png' }, { path: 'assets/bb22', ext: 'ttf' }] },
        android: { bundle: '_expo/static/js/android/index-2.hbc', assets: [{ path: 'assets/aa11', ext: 'png' }] },
      },
    }),
  );
  const readBytes = async (path: string) => {
    const f = files[path];
    if (!f) throw new Error(`No file ${path}`);
    return f;
  };
  return { files, readBytes };
}

test('hashes bytes as base64url SHA-256 with no padding', async () => {
  const bytes = enc(`launch ${Date.now()}`);
  assert.equal(await hashBytes(bytes), base64url(bytes));
});

test('maps asset extensions to content types', () => {
  assert.equal(contentTypeFor('png'), 'image/png');
  assert.equal(contentTypeFor('TTF'), 'font/ttf');
  assert.equal(contentTypeFor('bin'), 'application/octet-stream');
});

test('reads one platform of an expo export with hashed files', async () => {
  const { files, readBytes } = exportFiles();
  const found = await readExport(readBytes, 'dist/', 'ios');
  assert.deepEqual(
    { ...found.launchAsset, bytes: undefined },
    { hash: base64url(files['dist/_expo/static/js/ios/index-1.hbc']!), key: 'index-1', contentType: 'application/javascript', bytes: undefined },
  );
  assert.deepEqual(
    found.assets.map(({ key, contentType, fileExtension, hash }) => ({ key, contentType, fileExtension, hash })),
    [
      { key: 'aa11', contentType: 'image/png', fileExtension: '.png', hash: base64url(files['dist/assets/aa11']!) },
      { key: 'bb22', contentType: 'font/ttf', fileExtension: '.ttf', hash: base64url(files['dist/assets/bb22']!) },
    ],
  );
});

test('refuses an export without the platform, or with no metadata', async () => {
  const { files, readBytes } = exportFiles();
  const meta = JSON.parse(new TextDecoder().decode(files['dist/metadata.json']));
  delete meta.fileMetadata.android;
  files['dist/metadata.json'] = enc(JSON.stringify(meta));
  await assert.rejects(readExport(readBytes, 'dist', 'android'), /no android bundle/);
  await assert.rejects(readExport(readBytes, 'build', 'ios'), /No readable metadata.json in build/);
});

test('refuses files outside the export folder and assets with no extension', async () => {
  for (const [path, ext, message] of [
    ['../secret', 'png', /outside its folder/],
    ['/etc/passwd', 'png', /outside its folder/],
    ['assets/aa11', '', /no usable ext/],
  ] as const) {
    const { files, readBytes } = exportFiles();
    files['dist/metadata.json'] = enc(
      JSON.stringify({ fileMetadata: { ios: { bundle: '_expo/static/js/ios/index-1.hbc', assets: [{ path, ext }] } } }),
    );
    await assert.rejects(readExport(readBytes, 'dist', 'ios'), message);
  }
});

test('the deploy client asks for missing assets, uploads raw bytes and publishes the bundle', async () => {
  const seen: { method: string; url: string; headers: Record<string, string>; body: unknown }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    seen.push({ method: init.method!, url, headers: init.headers as Record<string, string>, body: init.body });
    const answer = url.endsWith('/missing') ? { missing: ['h1'] } : url.includes('/assets/') ? { asset: { hash: 'h1' } } : { bundle: { id: 'b' } };
    return new Response(JSON.stringify(answer), { status: url.includes('/bundles/') ? 201 : 200 });
  }) as typeof globalThis.fetch;
  const client = createDeployClient({ key: 'vdk_test', base: 'https://v.test/', fetch, actor: { kind: 'cli' } });
  assert.deepEqual(await client.missingAssets(['h1', 'h2']), ['h1']);
  const bytes = enc('png');
  await client.uploadAsset('h1', bytes, 'image/png');
  const launchAsset = { hash: 'h0', key: 'index', contentType: 'application/javascript' };
  assert.deepEqual(
    await client.publishBundle('pay', { version: '1.0.0', platform: 'ios', runtimeVersion: '1', launchAsset, assets: [] }, { reason: 'Ship' }),
    { id: 'b' },
  );
  assert.deepEqual(
    seen.map((s) => [s.method, s.url]),
    [
      ['POST', 'https://v.test/api/deploy/assets/missing'],
      ['PUT', 'https://v.test/api/deploy/assets/h1'],
      ['POST', 'https://v.test/api/deploy/bundles/pay'],
    ],
  );
  assert.equal(seen[1]!.body, bytes);
  assert.equal(seen[1]!.headers['content-type'], 'image/png');
  assert.equal(seen[1]!.headers['x-versimo-actor'], 'cli');
  assert.equal(JSON.parse(seen[2]!.body as string).reason, 'Ship');
});

function publishContext(readBytes?: CommandContext['readBytes'], missing: (hashes: string[]) => string[] = (h) => h) {
  const calls: unknown[][] = [];
  const client = {
    settings: async () => ({ required: [] }),
    missingAssets: async (hashes: string[]) => {
      calls.push(['missing', hashes.length]);
      return missing(hashes);
    },
    uploadAsset: async (hash: string) => void calls.push(['upload', hash]),
    publishBundle: async (module: string, bundle: { runtimeVersion: string; assets: unknown[] }) => {
      calls.push(['publish', module, bundle.runtimeVersion, bundle.assets.length]);
      return { id: 'b' };
    },
  } as unknown as DeployClient;
  const context: CommandContext = { client: () => client, readFile: async () => '', readBytes };
  return { calls, context };
}

test('publish-bundle uploads only the assets the server is missing, then publishes', async () => {
  const { files, readBytes } = exportFiles();
  const have = base64url(files['dist/assets/aa11']!);
  const { calls, context } = publishContext(readBytes, (h) => h.filter((x) => x !== have));
  const out = (await runCommand(context, 'publish-bundle', { module: 'pay', version: '1.2.0', platform: 'ios', 'runtime-version': '7' })) as {
    uploaded: number;
    reused: number;
  };
  assert.deepEqual(out, { bundle: { id: 'b' }, uploaded: 2, reused: 1 });
  assert.deepEqual(calls.map((c) => c[0]), ['missing', 'upload', 'upload', 'publish']);
  assert.deepEqual(calls.at(-1), ['publish', 'pay', '7', 2]);
});

test('publish-bundle needs a runtime version, a known platform and file access', async () => {
  const { readBytes } = exportFiles();
  const { context } = publishContext(readBytes);
  await assert.rejects(runCommand(context, 'publish-bundle', { module: 'pay', version: '1.0.0', platform: 'ios' }), /needs runtime-version/);
  await assert.rejects(
    runCommand(context, 'publish-bundle', { module: 'pay', version: '1.0.0', platform: 'web', 'runtime-version': '1' }),
    /platform must be ios or android/,
  );
  const noFiles = publishContext(undefined).context;
  await assert.rejects(
    runCommand(noFiles, 'publish-bundle', { module: 'pay', version: '1.0.0', platform: 'ios', 'runtime-version': '1' }),
    (e: unknown) => e instanceof VersimoError && /needs file access/.test(e.message),
  );
});
