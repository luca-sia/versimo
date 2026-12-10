import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  browserStorage,
  buildRuntimeFile,
  createRuntime,
  httpRuntimeSource,
  runtimeStorageName,
  runtimeUrl,
  validateRuntimeFile,
  type RuntimeFetchResult,
  type RuntimeFile,
  type RuntimeStorage,
} from '../src/index.js';
import { cacheFolder, createRuntime as createNodeRuntime, fileStorage } from '../src/node.js';
import { makeRecord } from './helpers.js';

const START = Date.now();

function fileWith(version: string, updatedAt = new Date(START).toISOString()): RuntimeFile {
  return buildRuntimeFile('shop', [makeRecord({ last: '0.1.0', current: version, next: null, rollout: 0, updatedAt })]);
}

function memoryStorage(initial: string | null = null) {
  let value = initial;
  const writes: string[] = [];
  const storage: RuntimeStorage = {
    read: () => value,
    write: (v) => {
      value = v;
      writes.push(v);
    },
  };
  return { storage, writes, get: () => value };
}

function scriptedSource(files: RuntimeFile[]) {
  const calls: (string | null)[] = [];
  let i = 0;
  const source = async (etag: string | null): Promise<RuntimeFetchResult> => {
    calls.push(etag);
    const file = files[Math.min(i, files.length - 1)]!;
    const tag = `"r${file.revision}"`;
    i++;
    if (etag === tag) return { status: 'unchanged' };
    return { status: 'changed', file, etag: tag };
  };
  return { source, calls };
}

const down = async (): Promise<RuntimeFetchResult> => {
  throw new Error('offline');
};

test('buildRuntimeFile sorts modules, drops history and passes validation', () => {
  const file = buildRuntimeFile('shop', [
    makeRecord({ module: 'search', updatedAt: '2026-03-12T09:30:00Z' }),
    { ...makeRecord({ module: 'billing', updatedAt: '2026-03-13T09:30:00Z' }), history: [] } as never,
  ]);
  assert.deepEqual(
    file.modules.map((m) => m.module),
    ['billing', 'search'],
  );
  assert.equal(file.revision, Date.parse('2026-03-13T09:30:00Z'));
  assert.equal(file.signature, null);
  assert.equal('history' in file.modules[0]!, false);
  assert.deepEqual(validateRuntimeFile(file), { ok: true, errors: [] });
});

test('the runtime example passes validation', () => {
  const example = JSON.parse(readFileSync(new URL('../schema/examples/runtime.json', import.meta.url), 'utf8'));
  assert.deepEqual(validateRuntimeFile(example), { ok: true, errors: [] });
});

test('validateRuntimeFile names bad fields', () => {
  const r = validateRuntimeFile({ format: 2, app: '', revision: -1, updatedAt: 'x', modules: [{}], extra: 1 });
  assert.equal(r.ok, false);
  assert.ok(r.errors.includes('extra is not allowed'));
  assert.ok(r.errors.includes('format must be 1'));
  assert.ok(r.errors.some((e) => e.startsWith('modules[0].')));
});

test('runtimeUrl builds the per app address', () => {
  assert.equal(runtimeUrl('rk_abc', 'https://example.test/'), 'https://example.test/api/runtime/rk_abc.json');
});

test('httpRuntimeSource sends the saved ETag and reads 304 as unchanged', async () => {
  const seen: (string | undefined)[] = [];
  const f = (async (_url: string, init: { headers: Record<string, string> }) => {
    seen.push(init.headers['if-none-match']);
    if (init.headers['if-none-match'] === '"a"') return new Response(null, { status: 304 });
    return new Response(JSON.stringify(fileWith('1.0.0')), { status: 200, headers: { etag: '"a"' } });
  }) as unknown as typeof fetch;
  const source = httpRuntimeSource('https://example.test/x.json', f);
  const first = await source(null);
  assert.equal(first.status, 'changed');
  assert.equal(first.status === 'changed' && first.etag, '"a"');
  assert.deepEqual(await source('"a"'), { status: 'unchanged' });
  assert.deepEqual(seen, [undefined, '"a"']);
});

test('first start waits for the network and saves the copy', async () => {
  const { source } = scriptedSource([fileWith('1.0.0')]);
  const mem = memoryStorage();
  const rt = createRuntime({ source, storage: mem.storage, now: () => START });
  assert.equal(await rt.version('billing'), '1.0.0');
  assert.equal(rt.state().origin, 'network');
  assert.equal(mem.writes.length, 1);
  assert.equal(JSON.parse(mem.get()!).etag, `"r${fileWith('1.0.0').revision}"`);
});

test('a saved copy is served first and refreshed in the background', async () => {
  const old = fileWith('1.0.0', new Date(START - 60_000).toISOString());
  const mem = memoryStorage(JSON.stringify({ etag: '"old"', body: old }));
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const calls: (string | null)[] = [];
  const source = async (etag: string | null): Promise<RuntimeFetchResult> => {
    calls.push(etag);
    await gate;
    return { status: 'changed', file: fileWith('2.0.0'), etag: '"new"' };
  };
  const rt = createRuntime({ source, storage: mem.storage, now: () => START });
  assert.equal(await rt.version('billing'), '1.0.0');
  assert.equal(rt.state().origin, 'disk');
  assert.deepEqual(calls, ['"old"']);
  release();
  await rt.refresh();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(await rt.version('billing'), '2.0.0');
  assert.equal(rt.state().etag, '"new"');
});

test('bundled defaults are used when there is no copy and the API is down', async () => {
  const rt = createRuntime({ source: down, storage: false, defaults: fileWith('0.9.0'), now: () => START });
  assert.equal(await rt.version('billing'), '0.9.0');
  assert.equal(rt.state().origin, 'defaults');
});

test('a saved copy wins over bundled defaults when offline', async () => {
  const mem = memoryStorage(JSON.stringify({ etag: null, body: fileWith('1.5.0') }));
  const rt = createRuntime({ source: down, storage: mem.storage, defaults: fileWith('0.9.0'), now: () => START });
  assert.equal(await rt.version('billing'), '1.5.0');
  assert.equal(rt.state().origin, 'disk');
});

test('never throws: broken storage, bad files and no source give null', async () => {
  const broken: RuntimeStorage = {
    read: () => {
      throw new Error('denied');
    },
    write: () => {
      throw new Error('denied');
    },
  };
  const bad = async (): Promise<RuntimeFetchResult> => ({ status: 'changed', file: { nope: true }, etag: '"x"' });
  const a = createRuntime({ source: bad, storage: broken, now: () => START });
  assert.equal(await a.version('billing'), null);
  assert.equal(await a.resolve('billing'), null);
  const b = createRuntime({ storage: memoryStorage('{not json').storage });
  assert.equal(await b.record('billing'), null);
  assert.equal(b.state().origin, 'none');
  const c = createRuntime({ source: down, storage: false, defaults: { bad: true } as never });
  assert.equal(await c.version('billing'), null);
});

test('an invalid network file keeps the copy already in memory', async () => {
  let n = 0;
  const source = async (): Promise<RuntimeFetchResult> =>
    n++ === 0 ? { status: 'changed', file: fileWith('1.0.0'), etag: '"a"' } : { status: 'changed', file: {}, etag: '"b"' };
  const rt = createRuntime({ source, storage: false, now: () => START });
  await rt.ready();
  await rt.refresh(true);
  assert.equal(await rt.version('billing'), '1.0.0');
  assert.equal(rt.state().etag, '"a"');
});

test('refresh waits for the interval plus jitter', async () => {
  let t = START;
  const { source, calls } = scriptedSource([fileWith('1.0.0')]);
  const rt = createRuntime({ source, storage: false, refreshMs: 1000, jitterMs: 500, random: () => 0.5, now: () => t });
  await rt.ready();
  assert.equal(rt.state().nextRefreshAt, START + 1000 + 250);
  t = START + 1249;
  await rt.version('billing');
  assert.equal(calls.length, 1);
  t = START + 1250;
  await rt.version('billing');
  await rt.refresh();
  assert.equal(calls.length, 2);
  assert.equal(calls[1], `"r${fileWith('1.0.0').revision}"`);
});

test('a rollout adapter overrides the share on next only', async () => {
  const file = buildRuntimeFile('shop', [makeRecord({ updatedAt: new Date(START).toISOString() })]);
  const source = async (): Promise<RuntimeFetchResult> => ({ status: 'changed', file, etag: null });
  const rt = createRuntime({ source, storage: false, rollout: () => 100, now: () => START });
  assert.equal((await rt.record('billing'))!.rollout, 100);
  const off = createRuntime({ source, storage: false, rollout: () => 101, now: () => START });
  assert.equal((await off.record('billing'))!.rollout, 10);
});

test('origin requests stay under 0.1 percent of evaluations after warm up', async () => {
  let t = START;
  const { source, calls } = scriptedSource([fileWith('1.0.0')]);
  const rt = createRuntime({ source, storage: false, refreshMs: 30_000, now: () => t, random: () => 0.3 });
  await rt.ready();
  const evaluations = 100_000;
  for (let i = 0; i < evaluations; i++) {
    t += 10;
    await rt.version('billing', { userId: `u${i}` });
  }
  await rt.refresh();
  const requests = rt.state().fetches - 1;
  assert.equal(calls.length - 1, requests);
  assert.ok(requests > 0);
  assert.ok(requests / evaluations < 0.001, `${requests} requests for ${evaluations} evaluations`);
});

test('browserStorage uses a neutral key in localStorage', () => {
  assert.equal(browserStorage(), false);
  const g = globalThis as { localStorage?: unknown; document?: unknown };
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const data = new Map<string, string>();
  g.document = {};
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v) } });
  try {
    const s = browserStorage('app') as RuntimeStorage;
    s.write('x');
    assert.deepEqual([...data.keys()], ['rtc.app']);
    assert.equal(s.read(), 'x');
  } finally {
    delete g.document;
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else delete g.localStorage;
  }
});

test('fileStorage writes atomically and the Node runtime reads it on start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'versimo-rt-'));
  try {
    const path = join(dir, 'nested', 'rtc-shop.json');
    const { source } = scriptedSource([fileWith('3.0.0')]);
    const first = createNodeRuntime({ source, storage: fileStorage(path), now: () => START });
    assert.equal(await first.version('billing'), '3.0.0');
    assert.deepEqual(readdirSync(join(dir, 'nested')), ['rtc-shop.json']);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).body.modules[0].current, '3.0.0');
    const second = createNodeRuntime({ source: down, storage: fileStorage(path), now: () => START });
    assert.equal(await second.version('billing'), '3.0.0');
    assert.equal(second.state().origin, 'disk');
    assert.equal(await fileStorage(join(dir, 'missing.json')).read(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a source that never answers times out and falls back to defaults', async () => {
  const hung = () => new Promise<RuntimeFetchResult>(() => {});
  const rt = createRuntime({ source: hung, storage: false, defaults: fileWith('0.9.0'), timeoutMs: 20, now: () => START });
  assert.equal(await rt.version('billing'), '0.9.0');
  assert.equal(rt.state().origin, 'defaults');
  await rt.refresh(true);
  assert.equal(rt.state().fetches, 2);
});

test('the HTTP source gives up after the timeout', async () => {
  const stalled = ((_url: string, init: RequestInit) =>
    new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))) as typeof fetch;
  const rt = createRuntime({ key: 'rk_x', fetch: stalled, storage: false, defaults: fileWith('0.9.0'), timeoutMs: 20 });
  assert.equal(await rt.version('billing'), '0.9.0');
});

test('the saved copy is named after the app URL and kept in a private cache folder', async () => {
  assert.equal(runtimeStorageName({ name: 'shop' }), 'shop');
  assert.equal(runtimeStorageName({}), 'default');
  const a = runtimeStorageName({ key: 'rk_a' });
  assert.match(a, /^app-[0-9a-f]{8}$/);
  assert.notEqual(a, runtimeStorageName({ key: 'rk_b' }));
  assert.equal(a, runtimeStorageName({ url: runtimeUrl('rk_a') }));
  assert.ok(!a.includes('rk_a'));

  const dir = mkdtempSync(join(tmpdir(), 'versimo-cache-'));
  const before = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = dir;
  try {
    assert.equal(await cacheFolder(), join(dir, 'versimo'));
    const { source } = scriptedSource([fileWith('3.0.0')]);
    const rt = createNodeRuntime({ key: 'rk_a', source, now: () => START });
    assert.equal(await rt.version('billing'), '3.0.0');
    const path = join(dir, 'versimo', `rtc-${a}.json`);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).body.modules[0].current, '3.0.0');
    if (process.platform !== 'win32') {
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.equal(statSync(join(dir, 'versimo')).mode & 0o777, 0o700);
    }
    const other = createNodeRuntime({ key: 'rk_b', source: down, now: () => START });
    assert.equal(await other.version('billing'), null);
  } finally {
    if (before === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
