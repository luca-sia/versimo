import { isSemver, resolve, type ModuleRecord } from '../../src/index.js';
import { HttpError, json, sentEtags } from './http.js';
import type { Actor, StoredModule } from './store.js';

/** The part of an R2 object the update routes read. */
export interface StoredObject {
  body: ReadableStream | null;
  text(): Promise<string>;
  httpMetadata?: { contentType?: string };
}

/** Options for a bucket put, matching R2PutOptions. */
export interface PutOptions {
  httpMetadata?: { contentType?: string };
  onlyIf?: { etagDoesNotMatch?: string };
}

/** The part of an R2 bucket the update routes use. */
export interface UpdatesBucket {
  get(key: string): Promise<StoredObject | null>;
  head(key: string): Promise<unknown>;
  /** Returns null when an onlyIf condition is not met, as R2 does. */
  put(key: string, value: ArrayBuffer | string, options?: PutOptions): Promise<unknown>;
  delete(key: string): Promise<unknown>;
  list(options: { prefix: string; cursor?: string }): Promise<{ objects: ListedObject[]; truncated: boolean; cursor?: string }>;
}

export interface ListedObject {
  key: string;
  size: number;
  uploaded: Date;
}

/** The part of the Workers cache the asset route uses. */
export interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
  /** Clears one entry in this data centre. */
  delete?(request: Request): Promise<boolean>;
}

export interface UpdatesDeps {
  bucket?: UpdatesBucket;
  /** PKCS#8 PEM of the RSA key that signs manifests and directives. */
  signingKey?: string;
  cache?: EdgeCache;
  /** Largest single asset in bytes. */
  maxAssetBytes?: number;
  /** Most asset bytes one project may store. */
  maxProjectBytes?: number;
}

export const PLATFORMS = ['ios', 'android'] as const;
export type Platform = (typeof PLATFORMS)[number];

export interface BundleFile {
  hash: string;
  key: string;
  contentType: string;
  fileExtension?: string;
}

export interface StoredBundle {
  id: string;
  module: string;
  version: string;
  platform: Platform;
  runtimeVersion: string;
  createdAt: string;
  launchAsset: BundleFile;
  assets: BundleFile[];
  metadata: Record<string, string>;
  publishedBy: Actor;
  change: Partial<Record<(typeof CHANGE_FIELDS)[number], string>>;
}

const CHANGE_FIELDS = ['reason', 'ticket', 'environment'] as const;

const HASH = /^[A-Za-z0-9_-]{43}$/;
const MAX_MISSING = 2000;
const MAX_ASSETS = 2000;
const IMMUTABLE = 'public, max-age=31536000, immutable';
const MAX_ASSET_BYTES = 50 * 1024 * 1024;
const MAX_PROJECT_BYTES = 2 * 1024 * 1024 * 1024;
const ASSET_HEADERS = {
  'cache-control': IMMUTABLE,
  'content-type': 'application/octet-stream',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
};
const MANIFEST_HEADERS = {
  'expo-protocol-version': '1',
  'expo-sfv-version': '0',
  'cache-control': 'private, max-age=0',
  vary: 'accept, expo-platform, expo-runtime-version, expo-current-update-id, expo-expect-signature, eas-client-id, versimo-user-id',
};

const isPlatform = (value: unknown): value is Platform => PLATFORMS.includes(value as Platform);

/** A runtime version as the app sends it: 1 to 255 printable characters. */
export const isRuntimeVersion = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 255 && /^[\x21-\x7e]+$/.test(value);

export function base64url(bytes: ArrayBuffer | Uint8Array): string {
  let binary = '';
  for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A name based UUID: the same inputs always give the same id. */
export async function stableUuid(...parts: string[]): Promise<string> {
  const h = await hex(JSON.stringify(parts));
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Everything a project keeps in the bucket is under here, so deleting the project clears it. */
export const projectPrefix = (projectId: string) => `updates/${projectId}/`;
const assetKey = (projectId: string, hash: string) => `${assetPrefix(projectId)}${hash}`;
const assetPrefix = (projectId: string) => `${projectPrefix(projectId)}assets/`;
const bundleKey = (projectId: string, module: string, version: string, platform: Platform, runtime: string) =>
  `updates/${projectId}/bundles/${module}/${version}/${platform}/${encodeURIComponent(runtime)}.json`;

/** The versions to try for one user, best first: next falls back to current, current to last. */
export function candidates(record: ModuleRecord, userId: string | null): string[] {
  const r = resolve(record, { userId: userId ?? undefined });
  const chain = r.channel === 'next' ? [record.next, record.current, record.last] : r.channel === 'current' ? [record.current, record.last] : [record.last];
  if (r.reason === 'UNHEALTHY') chain.splice(1);
  return [...new Set(chain.filter((v): v is string => v !== null))];
}

type Structure = 'multipart' | 'json';

/** Proactive negotiation over the accept header. Null when nothing it accepts is served. */
export function negotiate(accept: string | null): Structure | null {
  if (!accept) return 'multipart';
  let best: { s: Structure; q: number } | null = null;
  for (const item of accept.split(',')) {
    const [type, ...params] = item.split(';').map((p) => p.trim().toLowerCase());
    const qParam = params.find((p) => p.startsWith('q='));
    const q = qParam ? Number(qParam.slice(2)) : 1;
    if (!(q > 0)) continue;
    const s: Structure | null =
      type === 'multipart/mixed' || type === 'multipart/*' || type === '*/*'
        ? 'multipart'
        : type === 'application/expo+json' || type === 'application/json'
          ? 'json'
          : null;
    if (s && (!best || q > best.q || (q === best.q && s === 'multipart'))) best = { s, q };
  }
  return best?.s ?? null;
}

let keyCache: { pem: string; key: Promise<CryptoKey> } | undefined;

function signingKeyFor(pem: string): Promise<CryptoKey> {
  if (keyCache?.pem !== pem) {
    const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    keyCache = { pem, key: crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']) };
  }
  return keyCache.key;
}

/** The keyid an expo-expect-signature header asks for, or null when it names none. */
export function expectedKeyId(header: string): string | null {
  return /(?:^|[,;\s])keyid="([^"]*)"/.exec(header)?.[1] ?? null;
}

/** The expo-signature value for one signed body: an RSA SHA-256 signature, base64, keyid main. */
export async function signBody(pem: string, body: string): Promise<string> {
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await signingKeyFor(pem), new TextEncoder().encode(body));
  let binary = '';
  for (const b of new Uint8Array(sig)) binary += String.fromCharCode(b);
  return `sig="${btoa(binary)}", keyid="main"`;
}

interface Part {
  name: string;
  body: string;
  signature?: string;
}

/** A multipart/mixed body. The boundary comes from the content, so the same parts give the same bytes. */
export async function multipart(parts: Part[]): Promise<{ body: string; contentType: string }> {
  const boundary = `versimo-${(await hex(JSON.stringify(parts))).slice(0, 32)}`;
  const chunks = parts.map((p) => {
    const head = [
      'content-type: application/json; charset=utf-8',
      `content-disposition: form-data; name="${p.name}"`,
      ...(p.signature ? [`expo-signature: ${p.signature}`] : []),
    ];
    return `--${boundary}\r\n${head.join('\r\n')}\r\n\r\n${p.body}\r\n`;
  });
  return { body: `${chunks.join('')}--${boundary}--\r\n`, contentType: `multipart/mixed; boundary=${boundary}` };
}

function file(value: unknown, what: string, needsExtension: boolean): BundleFile {
  const f = (value ?? {}) as Record<string, unknown>;
  if (typeof f.hash !== 'string' || !HASH.test(f.hash)) throw new HttpError(400, `${what} needs a hash: base64url SHA-256`);
  if (typeof f.key !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(f.key)) throw new HttpError(400, `${what} needs a key`);
  if (typeof f.contentType !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(f.contentType)) {
    throw new HttpError(400, `${what} needs a contentType`);
  }
  const out: BundleFile = { hash: f.hash, key: f.key, contentType: f.contentType };
  if (needsExtension) {
    if (typeof f.fileExtension !== 'string' || !/^\.[A-Za-z0-9]{1,16}$/.test(f.fileExtension)) {
      throw new HttpError(400, `${what} needs a fileExtension such as .png`);
    }
    out.fileExtension = f.fileExtension;
  }
  return out;
}

function metadataOf(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HttpError(400, 'metadata is an object of strings');
  const entries = Object.entries(value);
  if (entries.length > 50 || entries.some(([k, v]) => typeof v !== 'string' || k.length > 64 || v.length > 512)) {
    throw new HttpError(400, 'metadata is at most 50 short string values');
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

const sameBundle = (a: StoredBundle, b: StoredBundle) =>
  JSON.stringify([a.launchAsset, a.assets, a.metadata]) === JSON.stringify([b.launchAsset, b.assets, b.metadata]);

/** The request body, refused with 413 once it passes the limit. */
export async function readCapped(request: Request, limit: number, what = 'An asset'): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () => new HttpError(413, `${what} is at most ${limit} bytes`);
  if (Number(request.headers.get('content-length') ?? 0) > limit) throw tooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/**
 * The date the served version last took its place in the record, from the newest history entry that moved
 * a channel to it. A rollout step or a draft of another version leaves it as it was.
 */
export type ServedSince = (version: string) => Promise<string | null>;

const publicBundle = (b: StoredBundle) => ({
  id: b.id,
  module: b.module,
  version: b.version,
  platform: b.platform,
  runtimeVersion: b.runtimeVersion,
  createdAt: b.createdAt,
});

const sum = (objects: ListedObject[]) => objects.reduce((n, o) => n + o.size, 0);

/**
 * Uploads with the same time count each other. Nothing says which one was stored first, so a tie at the limit
 * may refuse both, and a retry then fits. Picking a winner by key could let both stay and pass the limit.
 */
const notAfter = (a: ListedObject, b: ListedObject) => a.uploaded.getTime() <= b.uploaded.getTime();

/** Every object under a prefix, across pages. */
export async function listAll(bucket: UpdatesBucket, prefix: string): Promise<ListedObject[]> {
  const out: ListedObject[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor });
    out.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

export function createUpdates(deps: UpdatesDeps = {}) {
  function bucket(): UpdatesBucket {
    if (!deps.bucket) throw new HttpError(503, 'Updates are not set up');
    return deps.bucket;
  }

  async function readBundle(projectId: string, module: string, version: string, platform: Platform, runtime: string) {
    const obj = await bucket().get(bundleKey(projectId, module, version, platform, runtime));
    return obj ? (JSON.parse(await obj.text()) as StoredBundle) : null;
  }

  /** The hashes in the list this project has not uploaded yet. */
  async function missingAssets(projectId: string, input: Record<string, unknown>): Promise<Response> {
    const b = bucket();
    const hashes = input.hashes;
    if (!Array.isArray(hashes) || hashes.length > MAX_MISSING || !hashes.every((h) => typeof h === 'string' && HASH.test(h))) {
      throw new HttpError(400, `hashes is a list of at most ${MAX_MISSING} base64url SHA-256 hashes`);
    }
    const unique = [...new Set(hashes as string[])];
    const found = await Promise.all(unique.map((h) => b.head(assetKey(projectId, h))));
    return json({ missing: unique.filter((_, i) => !found[i]) });
  }

  const listAssets = (projectId: string) => listAll(bucket(), assetPrefix(projectId));

  /** Stores one asset under its own hash, once. */
  async function putAsset(projectId: string, hash: string, request: Request): Promise<Response> {
    if (!HASH.test(hash)) throw new HttpError(400, 'The asset address is its base64url SHA-256 hash');
    const b = bucket();
    const key = assetKey(projectId, hash);
    if (await b.head(key)) return json({ asset: { hash } });
    const bytes = await readCapped(request, deps.maxAssetBytes ?? MAX_ASSET_BYTES);
    if (base64url(await crypto.subtle.digest('SHA-256', bytes)) !== hash) throw new HttpError(400, 'The bytes do not match the hash');
    const quota = deps.maxProjectBytes ?? MAX_PROJECT_BYTES;
    const full = (used: number) => new HttpError(413, `This project already stores ${used} of its ${quota} update bytes`);
    const checkExisting = (objects: ListedObject[], existing: ListedObject | undefined) => {
      if (!existing) throw full(sum(objects));
      if (sum(objects.filter((o) => notAfter(o, existing))) > quota) {
        throw full(sum(objects.filter((o) => o !== existing)));
      }
      return json({ asset: { hash } });
    };
    const listed = await listAssets(projectId);
    const existing = listed.find((o) => o.key === key);
    if (existing) return checkExisting(listed, existing);
    const before = sum(listed);
    if (before + bytes.byteLength > quota) throw full(before);
    // Only create when absent, so a racing second upload cannot overwrite the timestamp or delete a stored file.
    const created = await b.put(key, bytes.buffer, {
      httpMetadata: { contentType: 'application/octet-stream' },
      onlyIf: { etagDoesNotMatch: '*' },
    });
    const after = await listAssets(projectId);
    const mine = after.find((o) => o.key === key);
    if (!created) return checkExisting(after, mine);
    const ahead = mine ? after.filter((o) => notAfter(o, mine)) : after;
    if (sum(ahead) > quota) {
      await b.delete(key);
      throw full(sum(after.filter((o) => o !== mine)));
    }
    return json({ asset: { hash } }, 201);
  }

  /** Records one module version's bundle for one platform and runtime version. Its assets must be uploaded first. */
  async function publishBundle(projectId: string, modules: StoredModule[], module: string, input: Record<string, unknown>, by: Actor) {
    if (!modules.some((m) => m.module === module)) throw new HttpError(404, `No module called ${module}`);
    const { version, platform, runtimeVersion } = input;
    if (!isRuntimeVersion(runtimeVersion)) throw new HttpError(400, 'runtimeVersion is needed: the runtime version the bundle was built for');
    if (!isSemver(version)) throw new HttpError(400, 'version must be a semver string');
    if (!isPlatform(platform)) throw new HttpError(400, 'platform must be ios or android');
    const launchAsset = file(input.launchAsset, 'launchAsset', false);
    if (!Array.isArray(input.assets) || input.assets.length > MAX_ASSETS) throw new HttpError(400, `assets is a list of at most ${MAX_ASSETS}`);
    const assets = input.assets.map((a, i) => file(a, `assets[${i}]`, true));
    const metadata = metadataOf(input.metadata);
    const b = bucket();
    const hashes = [...new Set([launchAsset.hash, ...assets.map((a) => a.hash)])];
    const present = await Promise.all(hashes.map((h) => b.head(assetKey(projectId, h))));
    const absent = hashes.filter((_, i) => !present[i]);
    if (absent.length) throw new HttpError(400, `Upload these assets first: ${absent.join(', ')}`);
    const bundle: StoredBundle = {
      id: await stableUuid(module, version, platform, runtimeVersion, launchAsset.hash, ...assets.map((a) => a.hash).sort()),
      module,
      version,
      platform,
      runtimeVersion,
      createdAt: new Date().toISOString(),
      launchAsset,
      assets,
      metadata,
      publishedBy: by,
      change: Object.fromEntries(CHANGE_FIELDS.flatMap((f) => (typeof input[f] === 'string' ? [[f, input[f]]] : []))),
    };
    const key = bundleKey(projectId, module, version, platform, runtimeVersion);
    // Create only when absent, so two bundles for the same version cannot both succeed.
    const created = await b.put(key, JSON.stringify(bundle), {
      httpMetadata: { contentType: 'application/json' },
      onlyIf: { etagDoesNotMatch: '*' },
    });
    if (created) return json({ bundle: publicBundle(bundle) }, 201);
    const existing = await readBundle(projectId, module, version, platform, runtimeVersion);
    if (!existing) {
      throw new HttpError(409, `${module} ${version} for ${platform} runtime ${runtimeVersion} could not be published`);
    }
    if (!sameBundle(existing, bundle)) {
      throw new HttpError(409, `${module} ${version} for ${platform} runtime ${runtimeVersion} is already published with other files`);
    }
    return json({ bundle: publicBundle(existing) });
  }

  /**
   * The expo-updates manifest for one module. The record picks the version per user, and the newest
   * of the bundle date and the date that version took its place is the update date, so a rollback
   * reaches apps as a new update and other record changes leave the update as it was.
   */
  async function manifest(
    request: Request,
    readKey: string,
    record: ModuleRecord,
    projectId: string,
    servedSince: ServedSince = async () => record.updatedAt,
  ): Promise<Response> {
    const fail = (status: number, error: string) => json({ error }, status, { 'expo-protocol-version': '1' });
    const protocol = request.headers.get('expo-protocol-version') ?? '0';
    if (protocol !== '0' && protocol !== '1') return fail(406, 'This server speaks expo-updates protocol 0 and 1');
    const structure = negotiate(request.headers.get('accept'));
    if (!structure) return fail(406, 'Accept multipart/mixed, application/expo+json or application/json');
    const platform = request.headers.get('expo-platform');
    if (!isPlatform(platform)) return fail(400, 'Send expo-platform: ios or android');
    const runtime = request.headers.get('expo-runtime-version');
    if (!isRuntimeVersion(runtime)) return fail(400, 'Send expo-runtime-version: the app was built without one');
    const expected = request.headers.get('expo-expect-signature');
    const wantsSignature = expected !== null;
    if (wantsSignature && !deps.signingKey) return fail(503, 'Code signing is not set up');
    const keyId = wantsSignature ? expectedKeyId(expected) : null;
    if (keyId !== null && keyId !== 'main') return fail(400, `This server signs with keyid main, not ${keyId}`);
    bucket();

    const userId = request.headers.get('versimo-user-id') || request.headers.get('eas-client-id');
    let found: StoredBundle | null = null;
    for (const version of candidates(record, userId)) {
      found = await readBundle(projectId, record.module, version, platform, runtime);
      if (found) break;
    }

    const sign = (body: string) => (wantsSignature ? signBody(deps.signingKey!, body) : Promise.resolve(undefined));
    let update: { body: string; signature?: string } | null = null;
    if (found) {
      const since = (await servedSince(found.version)) ?? record.updatedAt;
      const createdAt = found.createdAt > since ? found.createdAt : since;
      const id = await stableUuid(found.id, createdAt);
      if (id !== request.headers.get('expo-current-update-id')) {
        const origin = new URL(request.url).origin;
        const url = (hash: string) => `${origin}/api/update-assets/${readKey}/${hash}`;
        const body = JSON.stringify({
          id,
          createdAt,
          runtimeVersion: found.runtimeVersion,
          launchAsset: { ...found.launchAsset, url: url(found.launchAsset.hash) },
          assets: found.assets.map((a) => ({ ...a, url: url(a.hash) })),
          metadata: { ...found.metadata, module: found.module, version: found.version },
          extra: {},
        });
        update = { body, signature: await sign(body) };
      }
    }

    let res: { body: string; contentType: string; signature?: string } | null;
    if (structure === 'json') {
      if (!update) return fail(406, 'No update to send, and a JSON answer cannot carry a directive');
      res = { body: update.body, contentType: 'application/expo+json', signature: update.signature };
    } else if (update) {
      res = await multipart([
        { name: 'manifest', ...update },
        { name: 'extensions', body: JSON.stringify({ assetRequestHeaders: {} }) },
      ]);
    } else if (protocol === '1') {
      const body = JSON.stringify({ type: 'noUpdateAvailable' });
      res = await multipart([{ name: 'directive', body, signature: await sign(body) }]);
    } else {
      res = null;
    }

    if (!res) return new Response(null, { status: 204, headers: MANIFEST_HEADERS });
    const etag = `"${await hex(res.contentType + '\n' + (res.signature ?? '') + '\n' + res.body)}"`;
    const headers: Record<string, string> = { ...MANIFEST_HEADERS, etag, 'content-type': res.contentType };
    if (res.signature) headers['expo-signature'] = res.signature;
    if (sentEtags(request).includes(etag)) return new Response(null, { status: 304, headers });
    return new Response(res.body, { headers });
  }

  /** One immutable asset, from the edge cache when it has it. */
  async function asset(request: Request, projectId: string, hash: string): Promise<Response> {
    if (!HASH.test(hash)) return json({ error: 'Not found' }, 404);
    const b = bucket();
    const etag = `"${hash}"`;
    const cacheKey = new Request(new URL(request.url).toString(), { method: 'GET' });
    const cached = await deps.cache?.match(cacheKey);
    if (sentEtags(request).includes(etag)) {
      if (!cached && !(await b.head(assetKey(projectId, hash)))) return json({ error: 'Not found' }, 404);
      return new Response(null, { status: 304, headers: { ...ASSET_HEADERS, etag } });
    }
    if (cached) return cached;
    const obj = await b.get(assetKey(projectId, hash));
    if (!obj) return json({ error: 'Not found' }, 404);
    const res = new Response(obj.body, { headers: { ...ASSET_HEADERS, etag } });
    if (!deps.cache) return res;
    await deps.cache.put(cacheKey, res.clone());
    return res;
  }

  /** Deletes every bundle, asset and picture stored for one project. */
  async function deleteProject(projectId: string): Promise<void> {
    if (!deps.bucket) return;
    const b = deps.bucket;
    const keys = (await listAll(b, projectPrefix(projectId))).map((o) => o.key);
    for (let i = 0; i < keys.length; i += 100) {
      await Promise.all(keys.slice(i, i + 100).map((key) => b.delete(key)));
    }
  }

  return { manifest, asset, missingAssets, putAsset, publishBundle, deleteProject };
}
