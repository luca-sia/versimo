import type { BundleFile, BundlePlatform } from './bundle.js';
import { changeFields, NO_CHANGE_RULES, type ChangeFields, type ChangeSettings } from './change.js';
import type { SitePage } from './pages.js';
import { VersimoError } from './types.js';

export interface DeployModule {
  module: string;
  last: string | null;
  current: string;
  next: string | null;
  rollout: number;
  healthy: boolean;
  updatedAt: string;
}

export interface DeployHistoryEntry {
  module: string;
  at: string;
  action: string;
  from: string | null;
  to: string | null;
  by: string | null;
  byUser: string | null;
  actor: 'app' | 'cli' | 'mcp' | 'deploy' | 'github';
  client: string | null;
  /** Only a registry save has one: the change fields it carried and the pins it changed. */
  detail?: { change: ChangeFields; pins: { holder: string; from: string | null; to: string | null }[] };
}

export interface PublishedBundle {
  id: string;
  module: string;
  version: string;
  platform: BundlePlatform;
  runtimeVersion: string;
  createdAt: string;
}

export interface BundleInput {
  version: string;
  platform: BundlePlatform;
  runtimeVersion: string;
  launchAsset: BundleFile;
  assets: BundleFile[];
  metadata?: Record<string, string>;
}

export interface DeployActor {
  kind: 'cli' | 'mcp';
  /** Letters, digits, dots, dashes or underscores, up to 48. Needed for an MCP, for example `Claude-CLI-ab12cd`. */
  client?: string;
}

export interface DeployClientOptions {
  /** The project's deploy key from versimo.dev, `vdk_...`. Keep it in CI secrets only. */
  key: string;
  /** Default `https://versimo.dev`. */
  base?: string;
  /** Fetch implementation. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Who is changing modules. Without it the history shows the deploy key. */
  actor?: DeployActor;
}

export interface DeployClient {
  list(): Promise<DeployModule[]>;
  create(module: string, current: string, last?: string, change?: ChangeFields): Promise<DeployModule>;
  draft(module: string, version: string, opts?: { patch?: boolean } & ChangeFields): Promise<DeployModule>;
  rollout(module: string, share: number, change?: ChangeFields): Promise<DeployModule>;
  promote(module: string, change?: ChangeFields): Promise<DeployModule>;
  rollback(module: string, change?: ChangeFields): Promise<DeployModule>;
  /** The project's history, newest first. */
  history(limit?: number): Promise<DeployHistoryEntry[]>;
  /** The change request fields the project needs on every change. */
  settings(): Promise<ChangeSettings>;
  /** The asset hashes the project has not uploaded yet, at most 2000 per call. */
  missingAssets(hashes: string[]): Promise<string[]>;
  uploadAsset(hash: string, bytes: Uint8Array<ArrayBuffer>, contentType: string): Promise<void>;
  /** Records a module version's update bundle once its assets are uploaded. */
  publishBundle(module: string, bundle: BundleInput, change?: ChangeFields): Promise<PublishedBundle>;
  /** Replaces the map of pages. `unknown` names modules on it that the project does not have. */
  sendPages(pages: SitePage[], change?: ChangeFields): Promise<{ pages: number; unknown: string[] }>;
}

/** Changes a versimo.dev project's modules from CI, with its deploy key. */
export function createDeployClient(options: DeployClientOptions): DeployClient {
  const base = `${(options.base ?? 'https://versimo.dev').replace(/\/+$/, '')}/api/deploy`;
  const headers: Record<string, string> = { authorization: `Bearer ${options.key}`, 'content-type': 'application/json' };
  if (options.actor) headers['x-versimo-actor'] = options.actor.kind;
  if (options.actor?.client) headers['x-versimo-client'] = options.actor.client;

  async function call(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: object,
    missing?: object,
    raw?: { bytes: Uint8Array<ArrayBuffer>; contentType: string },
  ): Promise<Record<string, unknown>> {
    const f = options.fetch ?? globalThis.fetch;
    const res = await f(base + path, {
      method,
      headers: raw ? { ...headers, 'content-type': raw.contentType } : headers,
      body: raw ? raw.bytes : method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    if (res.status === 404 && missing) return missing as Record<string, unknown>;
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const reason = typeof data.error === 'string' ? data.error : `HTTP ${res.status}`;
      throw new VersimoError(res.status === 401 ? 'SOURCE_ERROR' : 'INVALID_INPUT', `Versimo refused: ${reason}`);
    }
    return data;
  }

  const one = async (path: string, body: object, change: ChangeFields = {}) =>
    (await call('POST', `/modules${path}`, { ...body, ...changeFields(change) })).module as DeployModule;
  const at = (module: string, action: string) => `/${encodeURIComponent(module)}/${action}`;

  return {
    list: async () => (await call('GET', '/modules')).modules as DeployModule[],
    create: (module, current, last, change) => one('', { module, current, last }, change),
    draft: (module, version, opts) => one(at(module, 'draft'), { version, patch: opts?.patch === true }, opts),
    rollout: (module, share, change) => one(at(module, 'rollout'), { rollout: share }, change),
    promote: (module, change) => one(at(module, 'promote'), {}, change),
    rollback: (module, change) => one(at(module, 'rollback'), {}, change),
    history: async (limit = 50) => (await call('GET', `/history?limit=${limit}`)).history as DeployHistoryEntry[],
    settings: async () =>
      (await call('GET', '/settings', undefined, { changeRequest: NO_CHANGE_RULES })).changeRequest as ChangeSettings,
    missingAssets: async (hashes) => (await call('POST', '/assets/missing', { hashes })).missing as string[],
    uploadAsset: async (hash, bytes, contentType) => {
      await call('PUT', `/assets/${encodeURIComponent(hash)}`, undefined, undefined, { bytes, contentType });
    },
    publishBundle: async (module, bundle, change = {}) =>
      (await call('POST', `/bundles/${encodeURIComponent(module)}`, { ...bundle, ...changeFields(change) })).bundle as PublishedBundle,
    sendPages: async (pages, change = {}) =>
      (await call('PUT', '/pages', { pages, ...changeFields(change) })) as unknown as { pages: number; unknown: string[] },
  };
}
