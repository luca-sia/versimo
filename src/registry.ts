import { resolve } from './resolve.js';
import { isSemver } from './semver.js';
import type { Channel, Context, ModuleRecord, ResolutionReason } from './types.js';
import type { ValidationResult } from './validate.js';

export const REGISTRY_FORMAT = 1;

export interface RegistryRoute {
  path: string;
  holder: string;
}

export interface RegistryHolder {
  holder: string;
  module: string;
  version?: string;
  props?: Record<string, unknown>;
}

export interface RegistryRecord {
  $schema?: string;
  format: typeof REGISTRY_FORMAT;
  registry: string;
  updatedAt: string;
  routes: RegistryRoute[];
  holders: RegistryHolder[];
}

export type FilledReason = ResolutionReason | 'PINNED' | 'FALLBACK' | 'NO_RECORD' | 'NOT_IN_APP';

export interface FilledHolder {
  holder: string;
  module: string;
  version: string | null;
  channel: Channel | null;
  reason: FilledReason;
  props: Record<string, unknown>;
}

export interface RegistryContext extends Context {
  available?: Record<string, string[]>;
}

export interface RouteMatch {
  holder: string;
  params: Record<string, string>;
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const LITERAL = /^[A-Za-z0-9._~-]+$/;
const PARAM = /^:[A-Za-z][A-Za-z0-9_]*$/;
const KEYS = ['$schema', 'format', 'registry', 'updatedAt', 'routes', 'holders'];
const ROUTE_KEYS = ['path', 'holder'];
const HOLDER_KEYS = ['holder', 'module', 'version', 'props'];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const segmentsOf = (path: string) => (path === '/' ? [] : path.slice(1).split('/'));

function pathError(path: unknown): string | null {
  if (typeof path !== 'string' || !path.startsWith('/')) return 'must start with /';
  if (path === '/') return null;
  const segments = segmentsOf(path);
  const names = new Set<string>();
  for (const [i, s] of segments.entries()) {
    if (s === '*') {
      if (i !== segments.length - 1) return 'may use * only as the last segment';
    } else if (PARAM.test(s)) {
      if (names.has(s)) return `names ${s} twice`;
      names.add(s);
    } else if (!LITERAL.test(s)) {
      return `has a bad segment "${s}"`;
    }
  }
  return null;
}

const shapeOf = (path: string) =>
  segmentsOf(path)
    .map((s) => (s.startsWith(':') ? ':' : s))
    .join('/');

export function validateRegistry(record: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObject(record)) return { ok: false, errors: ['registry must be an object'] };
  for (const key of Object.keys(record)) {
    if (!KEYS.includes(key)) errors.push(`${key} is not allowed`);
  }
  if (record.$schema !== undefined && typeof record.$schema !== 'string') errors.push('$schema must be a string');
  if (record.format !== REGISTRY_FORMAT) errors.push(`format must be ${REGISTRY_FORMAT}`);
  if (typeof record.registry !== 'string' || !SLUG.test(record.registry)) {
    errors.push('registry must be a lower-case slug such as "shop-app"');
  }
  if (typeof record.updatedAt !== 'string' || !DATE_TIME.test(record.updatedAt) || Number.isNaN(Date.parse(record.updatedAt))) {
    errors.push('updatedAt must be an ISO 8601 date-time');
  }

  const holders = new Set<string>();
  if (!Array.isArray(record.holders)) {
    errors.push('holders must be an array');
  } else {
    record.holders.forEach((h, i) => {
      const at = `holders[${i}]`;
      if (!isObject(h)) {
        errors.push(`${at} must be an object`);
        return;
      }
      for (const key of Object.keys(h)) {
        if (!HOLDER_KEYS.includes(key)) errors.push(`${at}.${key} is not allowed`);
      }
      if (typeof h.holder !== 'string' || !SLUG.test(h.holder)) {
        errors.push(`${at}.holder must be a lower-case slug`);
      } else if (holders.has(h.holder)) {
        errors.push(`${at}.holder must be unique`);
      } else {
        holders.add(h.holder);
      }
      if (typeof h.module !== 'string' || !SLUG.test(h.module)) errors.push(`${at}.module must be a lower-case slug`);
      if (h.version !== undefined && !isSemver(h.version)) errors.push(`${at}.version must be a semver string`);
      if (h.props !== undefined && !isObject(h.props)) errors.push(`${at}.props must be an object`);
    });
  }

  if (!Array.isArray(record.routes)) {
    errors.push('routes must be an array');
  } else {
    const shapes = new Set<string>();
    record.routes.forEach((r, i) => {
      const at = `routes[${i}]`;
      if (!isObject(r)) {
        errors.push(`${at} must be an object`);
        return;
      }
      for (const key of Object.keys(r)) {
        if (!ROUTE_KEYS.includes(key)) errors.push(`${at}.${key} is not allowed`);
      }
      const bad = pathError(r.path);
      if (bad !== null) {
        errors.push(`${at}.path ${bad}`);
      } else {
        const shape = shapeOf(r.path as string);
        if (shapes.has(shape)) errors.push(`${at}.path must be unique`);
        shapes.add(shape);
      }
      if (typeof r.holder !== 'string' || !SLUG.test(r.holder)) {
        errors.push(`${at}.holder must be a lower-case slug`);
      } else if (Array.isArray(record.holders) && !holders.has(r.holder)) {
        errors.push(`${at}.holder must name one of holders`);
      }
    });
  }

  return { ok: errors.length === 0, errors };
}

export function matchRoute(registry: RegistryRecord, path: string): RouteMatch | null {
  const clean = path.split(/[?#]/)[0] ?? '';
  const trimmed = clean.length > 1 && clean.endsWith('/') ? clean.slice(0, -1) : clean;
  if (!trimmed.startsWith('/')) return null;
  const parts = segmentsOf(trimmed);
  for (const route of registry.routes) {
    const pattern = segmentsOf(route.path);
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < pattern.length && ok; i++) {
      const p = pattern[i] as string;
      if (p === '*') {
        params['*'] = parts.slice(i).join('/');
        return { holder: route.holder, params };
      }
      const part = parts[i];
      if (part === undefined || part === '') ok = false;
      else if (p.startsWith(':')) params[p.slice(1)] = part;
      else if (p !== part) ok = false;
    }
    if (ok && parts.length === pattern.length) return { holder: route.holder, params };
  }
  return null;
}

type RecordLike = Pick<ModuleRecord, 'module' | 'last' | 'current' | 'next' | 'rollout' | 'healthy'>;

function fill(h: RegistryHolder, record: RecordLike | undefined, ctx: RegistryContext): Omit<FilledHolder, 'holder' | 'module' | 'props'> {
  const shipped = ctx.available === undefined ? null : (ctx.available[h.module] ?? []);
  const inApp = (v: string) => shipped === null || shipped.includes(v);
  if (h.version !== undefined) {
    return inApp(h.version)
      ? { version: h.version, channel: null, reason: 'PINNED' }
      : { version: null, channel: null, reason: 'NOT_IN_APP' };
  }
  if (record === undefined) return { version: null, channel: null, reason: 'NO_RECORD' };
  const r = resolve(record as ModuleRecord, ctx);
  if (inApp(r.version)) return { version: r.version, channel: r.channel, reason: r.reason };
  const fallbacks: [Channel, string | null][] = [
    ...(r.reason === 'UNHEALTHY' ? [] : [['current', record.current] as [Channel, string | null]]),
    ['last', record.last],
  ];
  for (const [channel, version] of fallbacks) {
    if (version !== null && version !== r.version && inApp(version)) return { version, channel, reason: 'FALLBACK' };
  }
  return { version: null, channel: null, reason: 'NOT_IN_APP' };
}

export function resolveRegistry(registry: RegistryRecord, modules: readonly RecordLike[], ctx: RegistryContext = {}): FilledHolder[] {
  const byName = new Map(modules.map((m) => [m.module, m]));
  return registry.holders.map((h) => ({
    holder: h.holder,
    module: h.module,
    ...fill(h, byName.get(h.module), ctx),
    props: h.props ?? {},
  }));
}
