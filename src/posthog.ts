import type { HealthChecks, HealthObservation } from './health.js';
import { VersimoError, type ModuleRecord, type RolloutFn } from './types.js';

export type { RolloutFn };

export interface PostHogRolloutOptions {
  /** The PostHog project API key (starts with `phc_`). It is a public key. */
  apiKey: string;
  /** PostHog ingestion host. Default `https://eu.i.posthog.com`. Use `https://us.i.posthog.com` for US projects. */
  host?: string;
  /** How long one PostHog answer is cached, in milliseconds. Default 30000. */
  ttlMs?: number;
  /** Clock for the cache, in milliseconds. Mainly for tests. */
  now?: () => number;
  /** Fetch implementation. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

/** The PostHog flag that carries the share for a module. */
export function postHogFlagKey(module: string): string {
  return `versimo-${module}`;
}

/** The fixed distinct id sent to PostHog. No user id ever leaves the app. */
export const POSTHOG_DISTINCT_ID = 'versimo';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Reads the share on `next` from one flag in a PostHog `/flags?v=2` answer.
 *
 * - No flag: null, so the record's own rollout is used.
 * - Flag off: 0. Turning the flag off takes everyone off `next`.
 * - Flag on with a payload `{"rollout": n}`, n an integer from 0 to 100: n.
 * - Anything else: null.
 *
 * The payload may be a JSON string, as PostHog sends it, or an object.
 * Who lands on `next` is still decided by `bucketFor`, never by PostHog.
 */
export function rolloutFromFlag(flag: unknown): number | null {
  if (!isObject(flag)) return null;
  if (flag.enabled === false) return 0;
  if (flag.enabled !== true) return null;
  let payload = isObject(flag.metadata) ? flag.metadata.payload : undefined;
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload);
    } catch {
      return null;
    }
  }
  if (!isObject(payload)) return null;
  const n = payload.rollout;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 100 ? n : null;
}

/**
 * A rollout source backed by PostHog feature flags, for `createClient({ rollout })`.
 *
 * One request to `<host>/flags?v=2` is made per TTL for all modules. The request
 * carries only the project key and the fixed distinct id `versimo`, so no user id
 * or other user data is sent. When PostHog cannot be reached the last good answer
 * is kept, and with none the record's own rollout is used.
 */
export function postHogRollout(options: PostHogRolloutOptions): RolloutFn {
  if (!options.apiKey) throw new VersimoError('INVALID_INPUT', 'postHogRollout needs an apiKey');
  const ttlMs = options.ttlMs ?? 30_000;
  const now = options.now ?? Date.now;
  const url = `${(options.host ?? 'https://eu.i.posthog.com').replace(/\/+$/, '')}/flags?v=2`;
  let cached: { flags: Record<string, unknown>; expires: number } | undefined;
  let inflight: Promise<Record<string, unknown> | undefined> | undefined;

  async function load(): Promise<Record<string, unknown>> {
    const f = options.fetch ?? globalThis.fetch;
    if (!f) throw new VersimoError('SOURCE_ERROR', 'No fetch available. Pass the `fetch` option.');
    const res = await f(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: options.apiKey, distinct_id: POSTHOG_DISTINCT_ID }),
    });
    if (!res.ok) throw new VersimoError('SOURCE_ERROR', `PostHog returned ${res.status}`);
    const body: unknown = await res.json();
    if (!isObject(body) || !isObject(body.flags)) throw new VersimoError('SOURCE_ERROR', 'PostHog answer has no flags');
    return body.flags;
  }

  async function flags(): Promise<Record<string, unknown> | undefined> {
    if (cached && cached.expires > now()) return cached.flags;
    inflight ??= load()
      .then((fresh) => {
        cached = { flags: fresh, expires: now() + ttlMs };
        return fresh;
      })
      .catch(() => {
        // Keep the last good answer for another TTL. With none, use the record.
        if (cached) cached = { flags: cached.flags, expires: now() + ttlMs };
        return cached?.flags;
      })
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  }

  return async (module) => {
    const all = await flags();
    return all ? rolloutFromFlag(all[postHogFlagKey(module)]) : null;
  };
}

/**
 * PostHog error tracking. Tag your events with the module and the version the
 * user got. The error rate is `$exception` events over all events for that
 * module and version in the window.
 */
export interface PostHogOptions {
  /** Default `https://us.posthog.com`. Use `https://eu.posthog.com` for the EU cloud. */
  host?: string;
  projectId: string | number;
  /** A personal API key with query read access. Keep it in your secret store. */
  apiKey: string;
  /** How far back to look, in minutes. Default 5. */
  windowMinutes?: number;
  /** Event property with the module slug. Default `versimo_module`. */
  moduleProperty?: string;
  /** Event property with the version. Default `versimo_version`. */
  versionProperty?: string;
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

async function posthogCounts(
  f: typeof fetch,
  o: PostHogOptions,
  module: string,
  version: string,
): Promise<HealthObservation> {
  const moduleProp = o.moduleProperty ?? 'versimo_module';
  const versionProp = o.versionProperty ?? 'versimo_version';
  if (!IDENT.test(moduleProp) || !IDENT.test(versionProp)) {
    throw new VersimoError('INVALID_INPUT', 'PostHog property names must be plain identifiers');
  }
  const minutes = o.windowMinutes ?? 5;
  if (!Number.isInteger(minutes) || minutes < 1) {
    throw new VersimoError('INVALID_INPUT', 'windowMinutes must be a whole number of 1 or more');
  }
  const host = (o.host ?? 'https://us.posthog.com').replace(/\/+$/, '');
  const query =
    `SELECT countIf(event = '$exception'), count() FROM events ` +
    `WHERE properties.${moduleProp} = {module} AND properties.${versionProp} = {version} ` +
    `AND timestamp > now() - toIntervalMinute(${minutes})`;
  let res: Response;
  try {
    res = await f(`${host}/api/projects/${encodeURIComponent(String(o.projectId))}/query/`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${o.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: { kind: 'HogQLQuery', query, values: { module, version } } }),
    });
  } catch (err) {
    throw new VersimoError('SOURCE_ERROR', `PostHog query failed: ${(err as Error).message}`);
  }
  if (!res.ok) throw new VersimoError('SOURCE_ERROR', `PostHog query returned ${res.status}`);
  const body = (await res.json()) as { results?: unknown[][] };
  const row = body.results?.[0];
  const errors = Number(row?.[0] ?? 0);
  const requests = Number(row?.[1] ?? 0);
  if (!Number.isInteger(errors) || !Number.isInteger(requests)) {
    throw new VersimoError('SOURCE_ERROR', 'PostHog query returned an unexpected shape');
  }
  return { requests, errors };
}

export function postHogObserve(
  options: PostHogOptions & { fetch?: typeof fetch },
): (module: string, record: ModuleRecord, checks?: HealthChecks) => Promise<HealthObservation> {
  return async (module, record, checks) => {
    if (checks && checks.maxErrorRate === undefined) return {};
    const f = options.fetch ?? globalThis.fetch;
    if (!f) throw new VersimoError('SOURCE_ERROR', 'No fetch available. Pass the `fetch` option.');
    return posthogCounts(f, options, module, record.current);
  };
}
