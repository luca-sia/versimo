import { createHash, generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ChangeSettings } from '../../src/change.js';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';
import type { Store } from '../src/store.js';
import type { ListedObject, PutOptions, StoredObject, UpdatesBucket } from '../src/updates.js';

export class MemoryBucket implements UpdatesBucket {
  readonly objects = new Map<string, { bytes: Uint8Array<ArrayBuffer>; contentType?: string; uploaded: Date }>();
  puts = 0;
  gets = 0;

  async get(key: string): Promise<StoredObject | null> {
    this.gets++;
    const o = this.objects.get(key);
    if (!o) return null;
    return {
      body: new Response(o.bytes).body,
      text: async () => new TextDecoder().decode(o.bytes),
      httpMetadata: { contentType: o.contentType },
    };
  }

  async head(key: string) {
    return this.objects.has(key) ? { key } : null;
  }

  async put(key: string, value: ArrayBuffer | string, options?: PutOptions) {
    this.puts++;
    if (options?.onlyIf?.etagDoesNotMatch === '*' && this.objects.has(key)) return null;
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
    this.objects.set(key, { bytes, contentType: options?.httpMetadata?.contentType, uploaded: new Date() });
    return {};
  }

  async delete(key: string) {
    this.objects.delete(key);
  }

  async list({ prefix, cursor }: { prefix: string; cursor?: string }) {
    const all: ListedObject[] = [...this.objects]
      .filter(([k]) => k.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, o]) => ({ key, size: o.bytes.byteLength, uploaded: o.uploaded }));
    const rest = cursor ? all.filter((o) => o.key > cursor) : all;
    const objects = rest.slice(0, 2);
    return rest.length > 2 ? { objects, truncated: true, cursor: objects[1]!.key } : { objects, truncated: false };
  }
}

export class SlowBucket extends MemoryBucket {
  private readonly wait = () => new Promise((r) => setTimeout(r, 1 + Math.random() * 5));

  override async get(key: string) {
    await this.wait();
    return super.get(key);
  }

  override async put(key: string, value: ArrayBuffer | string, options?: PutOptions) {
    await this.wait();
    return super.put(key, value, options);
  }

  override async list(options: { prefix: string; cursor?: string }) {
    await this.wait();
    return super.list(options);
  }
}

export class MemoryCache {
  readonly entries = new Map<string, Response>();

  async match(request: Request) {
    return this.entries.get(request.url)?.clone();
  }

  async put(request: Request, response: Response) {
    this.entries.set(request.url, response);
  }
}

export const hashOf = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('base64url');

export function keyPair() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

/** Checks an expo-signature value against the body with the public key, as expo-updates does. */
export function verifySignature(publicKey: string, signature: string | null | undefined, body: string): boolean {
  const sig = /sig="([^"]+)"/.exec(signature ?? '')?.[1];
  if (!sig || !/keyid="main"/.test(signature!)) return false;
  return verify('sha256', Buffer.from(body), publicKey, Buffer.from(sig, 'base64'));
}

export interface ParsedPart {
  name: string;
  headers: Record<string, string>;
  body: string;
}

/** Splits a multipart/mixed answer the way the expo-updates client reads it. */
export function parseMultipart(contentType: string | null, text: string): ParsedPart[] {
  const boundary = /boundary=([^;]+)/.exec(contentType ?? '')?.[1];
  if (!boundary) throw new Error(`No boundary in ${contentType}`);
  if (!text.endsWith(`--${boundary}--\r\n`)) throw new Error('No closing boundary');
  return text
    .split(`--${boundary}`)
    .slice(1, -1)
    .map((chunk) => {
      if (!chunk.startsWith('\r\n') || !chunk.endsWith('\r\n')) throw new Error('A part is not framed by CRLF');
      const inner = chunk.slice(2, -2);
      const split = inner.indexOf('\r\n\r\n');
      const headers: Record<string, string> = {};
      for (const line of inner.slice(0, split).split('\r\n')) {
        const at = line.indexOf(':');
        headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
      }
      const name = /name="([^"]+)"/.exec(headers['content-disposition'] ?? '')?.[1] ?? '';
      return { name, headers, body: inner.slice(split + 4) };
    });
}

export interface ExpoExport {
  dir: string;
  bundle: Uint8Array;
  assets: { path: string; ext: string; bytes: Uint8Array }[];
}

/** An `npx expo export` folder in the shape expo writes: metadata.json, the Hermes bundles and md5 named assets. */
export async function writeExpoExport(label = String(Date.now())): Promise<ExpoExport> {
  const dir = await mkdtemp(join(tmpdir(), 'versimo-export-'));
  const bundle = new TextEncoder().encode(`var __BUNDLE_START_TIME__=0;console.log(${JSON.stringify(label)});`);
  const assetBytes = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, ...new TextEncoder().encode(label)]), new TextEncoder().encode(`font ${label}`)];
  const assets = assetBytes.map((bytes, i) => ({
    path: `assets/${createHash('md5').update(bytes).digest('hex')}`,
    ext: i === 0 ? 'png' : 'ttf',
    bytes,
  }));
  const bundlePath = `_expo/static/js/ios/index-${createHash('md5').update(bundle).digest('hex')}.hbc`;
  await mkdir(join(dir, '_expo/static/js/ios'), { recursive: true });
  await mkdir(join(dir, 'assets'), { recursive: true });
  await writeFile(join(dir, bundlePath), bundle);
  for (const a of assets) await writeFile(join(dir, a.path), a.bytes);
  const metadata = {
    version: 0,
    bundler: 'metro',
    fileMetadata: { ios: { bundle: bundlePath, assets: assets.map(({ path, ext }) => ({ path, ext })) } },
  };
  await writeFile(join(dir, 'metadata.json'), JSON.stringify(metadata));
  return { dir, bundle, assets };
}

export const READ_KEY = `vrk_${'r'.repeat(40)}`;
export const DEPLOY_KEY = `vdk_${'d'.repeat(40)}`;
export const ORIGIN = 'https://versimo.test';

const hex = (value: string) => createHash('sha256').update(value).digest('hex');

/** An app on a memory store (or the store given) and bucket, with a project, its read and deploy keys and the given signing key. */
export async function updatesApp(
  opts: {
    signingKey?: string;
    bucket?: MemoryBucket | null;
    cache?: MemoryCache;
    maxAssetBytes?: number;
    maxProjectBytes?: number;
    changeSettings?: () => Promise<ChangeSettings>;
    store?: Store;
    readKey?: string;
    deployKey?: string;
  } = {},
) {
  const store = opts.store ?? new MemoryStore();
  const readKey = opts.readKey ?? READ_KEY;
  const deployKey = opts.deployKey ?? DEPLOY_KEY;
  const ownerId = (await store.upsertUser({ issuer: 'https://idp.test', subject: `owner-${randomUUID()}`, email: null, name: null })).id;
  const project = await store.createProject(ownerId, 'Mobile');
  await store.setKey(ownerId, project.id, 'read', hex(readKey));
  await store.setKey(ownerId, project.id, 'deploy', hex(deployKey));
  const bucket = opts.bucket === null ? undefined : (opts.bucket ?? new MemoryBucket());
  const app = createApp({
    store,
    config: { issuer: 'https://idp.test', clientId: 'versimo', clientSecret: 'x', sessionSecret: 's'.repeat(40), appOrigin: ORIGIN },
    updates: { bucket, signingKey: opts.signingKey, cache: opts.cache, maxAssetBytes: opts.maxAssetBytes, maxProjectBytes: opts.maxProjectBytes },
    changeSettings: opts.changeSettings,
  });
  const deploy = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    app(
      new Request(`${ORIGIN}/api/deploy${path}`, {
        method,
        headers: { authorization: `Bearer ${deployKey}`, 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : body instanceof Uint8Array ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body),
      }),
    );
  return { app, store, ownerId, project, bucket, deploy, readKey, deployKey };
}

/** The headers a stock expo-updates client sends on a manifest check. */
export function expoHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'expo-protocol-version': '1',
    'expo-platform': 'ios',
    'expo-runtime-version': '1.0.0',
    accept: 'multipart/mixed,application/expo+json,application/json',
    ...extra,
  };
}

/** Serves an app over real HTTP on a free local port. */
export async function serve(app: (request: Request) => Promise<Response>): Promise<{ base: string; server: Server }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const answer = await app(
      new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers, body: hasBody ? Buffer.concat(chunks) : undefined }),
    );
    const out: Record<string, string> = {};
    answer.headers.forEach((value, key) => (out[key] = value));
    res.writeHead(answer.status, out);
    res.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}
