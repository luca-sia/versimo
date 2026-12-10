import { resolve } from './resolve.js';
import { validateRuntimeFile, type RuntimeFile, type RuntimeModule } from './runtime-file.js';
import type { Context, ModuleRecord, Resolution, RolloutFn } from './types.js';

export interface RuntimeStorage {
  read(): string | null | undefined | Promise<string | null | undefined>;
  write(value: string): void | Promise<void>;
}

export type RuntimeFetchResult =
  | { status: 'unchanged' }
  | { status: 'changed'; file: unknown; etag: string | null };

export type RuntimeSource = (etag: string | null) => Promise<RuntimeFetchResult>;

export interface RuntimeOptions {
  source?: RuntimeSource;
  url?: string;
  key?: string;
  base?: string;
  fetch?: typeof fetch;
  storage?: RuntimeStorage | false;
  name?: string;
  defaults?: RuntimeFile | null;
  refreshMs?: number;
  jitterMs?: number;
  now?: () => number;
  random?: () => number;
  rollout?: RolloutFn;
  timeoutMs?: number;
}

export type RuntimeOrigin = 'memory' | 'disk' | 'network' | 'defaults' | 'none';

export interface RuntimeState {
  origin: RuntimeOrigin;
  revision: number | null;
  etag: string | null;
  nextRefreshAt: number;
  fetches: number;
}

export interface VersimoRuntime {
  ready(): Promise<void>;
  refresh(force?: boolean): Promise<void>;
  record(module: string): Promise<ModuleRecord | null>;
  resolve(module: string, ctx?: Context): Promise<Resolution | null>;
  version(module: string, ctx?: Context): Promise<string | null>;
  source(module: string): Promise<ModuleRecord | null>;
  state(): RuntimeState;
}

interface Saved {
  etag: string | null;
  body: RuntimeFile;
}

export function runtimeUrl(key: string, base = 'https://versimo.dev'): string {
  return `${base.replace(/\/+$/, '')}/api/runtime/${encodeURIComponent(key)}.json`;
}

export function runtimeStorageName(options: Pick<RuntimeOptions, 'name' | 'url' | 'key' | 'base'>): string {
  if (options.name) return options.name;
  const url = options.url ?? (options.key ? runtimeUrl(options.key, options.base) : undefined);
  if (!url) return 'default';
  let h = 0x811c9dc5;
  for (let i = 0; i < url.length; i++) h = Math.imul(h ^ url.charCodeAt(i), 0x01000193);
  return `app-${(h >>> 0).toString(16).padStart(8, '0')}`;
}

export function httpRuntimeSource(url: string, fetchImpl?: typeof fetch, timeoutMs = 5000): RuntimeSource {
  return async (etag) => {
    const f = fetchImpl ?? globalThis.fetch;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (etag) headers['if-none-match'] = etag;
    const res = await f(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 304) return { status: 'unchanged' };
    if (!res.ok) throw new Error(String(res.status));
    return { status: 'changed', file: await res.json(), etag: res.headers.get('etag') };
  };
}

export function browserStorage(name = 'default'): RuntimeStorage | false {
  const g = globalThis as {
    document?: unknown;
    localStorage?: { getItem(k: string): string | null; setItem(k: string, v: string): void };
  };
  if (g.document === undefined) return false;
  const ls = quietly(() => g.localStorage);
  if (!ls) return false;
  const key = `rtc.${name}`;
  return {
    read: () => ls.getItem(key),
    write: (value) => ls.setItem(key, value),
  };
}

function quietly<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch {
    return undefined;
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function parseSaved(raw: string | null | undefined): Saved | null {
  if (!raw) return null;
  try {
    const saved = JSON.parse(raw) as Partial<Saved>;
    if (!validateRuntimeFile(saved.body).ok) return null;
    return { etag: typeof saved.etag === 'string' ? saved.etag : null, body: saved.body as RuntimeFile };
  } catch {
    return null;
  }
}

export function createRuntime(options: RuntimeOptions): VersimoRuntime {
  const refreshMs = options.refreshMs ?? 30_000;
  const jitterMs = options.jitterMs ?? Math.floor(refreshMs / 10);
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const timeoutMs = options.timeoutMs ?? 5000;
  const storage = options.storage === undefined ? browserStorage(runtimeStorageName(options)) : options.storage;
  const url = options.url ?? (options.key ? runtimeUrl(options.key, options.base) : undefined);
  const source = options.source ?? (url ? httpRuntimeSource(url, options.fetch, timeoutMs) : undefined);
  const defaults = options.defaults && validateRuntimeFile(options.defaults).ok ? options.defaults : null;

  let modules = new Map<string, RuntimeModule>();
  let file: RuntimeFile | null = null;
  let etag: string | null = null;
  let origin: RuntimeOrigin = 'none';
  let nextRefreshAt = 0;
  let fetches = 0;
  let starting: Promise<void> | undefined;
  let inflight: Promise<void> | undefined;

  const quiet = async <T>(work: () => T | Promise<T>): Promise<T | undefined> => {
    try {
      return await work();
    } catch {
      return undefined;
    }
  };

  function use(next: RuntimeFile, from: RuntimeOrigin, tag: string | null): void {
    file = next;
    etag = tag;
    origin = from;
    modules = new Map(next.modules.map((m) => [m.module, m]));
  }

  function schedule(): void {
    nextRefreshAt = now() + refreshMs + Math.floor(random() * (jitterMs + 1));
  }

  async function fetchOnce(): Promise<void> {
    if (!source) return;
    fetches++;
    const result = await quiet(() => withTimeout(source(etag), timeoutMs));
    schedule();
    if (!result) return;
    if (result.status === 'unchanged') {
      if (file && origin !== 'defaults') origin = 'network';
      return;
    }
    if (!validateRuntimeFile(result.file).ok) return;
    if (file && origin === 'network' && (result.file as RuntimeFile).revision < file.revision) return;
    use(result.file as RuntimeFile, 'network', result.etag);
    if (storage) {
      const saved: Saved = { etag: result.etag, body: result.file as RuntimeFile };
      await quiet(() => storage.write(JSON.stringify(saved)));
    }
  }

  function refresh(force = false): Promise<void> {
    if (!force && now() < nextRefreshAt) return Promise.resolve();
    inflight ??= fetchOnce().finally(() => {
      inflight = undefined;
    });
    return inflight;
  }

  function ready(): Promise<void> {
    starting ??= (async () => {
      const saved = storage ? parseSaved(await quiet(() => storage.read())) : null;
      if (saved) use(saved.body, 'disk', saved.etag);
      const first = refresh(true);
      if (saved) return;
      await first;
      if (!file && defaults) use(defaults, 'defaults', null);
    })();
    return starting;
  }

  async function withRollout(m: RuntimeModule): Promise<ModuleRecord> {
    if (!options.rollout) return { ...m };
    const share = await quiet(() => options.rollout!(m.module));
    if (typeof share !== 'number' || !Number.isInteger(share) || share < 0 || share > 100 || m.next === null) return { ...m };
    return { ...m, rollout: share };
  }

  async function record(module: string): Promise<ModuleRecord | null> {
    await ready();
    void refresh();
    const m = modules.get(module);
    return m ? withRollout(m) : null;
  }

  return {
    ready,
    refresh,
    record,
    source: record,
    async resolve(module, ctx) {
      const r = await record(module);
      return r ? resolve(r, ctx) : null;
    },
    async version(module, ctx) {
      const r = await record(module);
      return r ? resolve(r, ctx).version : null;
    },
    state: () => ({ origin, revision: file?.revision ?? null, etag, nextRefreshAt, fetches }),
  };
}
