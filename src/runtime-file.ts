import { validateRecord, type ValidationResult } from './validate.js';
import type { ModuleRecord } from './types.js';

export const RUNTIME_FORMAT = 1;

export type RuntimeModule = Omit<ModuleRecord, 'history' | '$schema'>;

export interface RuntimeFile {
  $schema?: string;
  format: typeof RUNTIME_FORMAT;
  app: string;
  revision: number;
  updatedAt: string;
  modules: RuntimeModule[];
  signature?: string | null;
}

const KEYS = ['$schema', 'format', 'app', 'revision', 'updatedAt', 'modules', 'signature'];
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function validateRuntimeFile(file: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObject(file)) return { ok: false, errors: ['file must be an object'] };
  for (const key of Object.keys(file)) {
    if (!KEYS.includes(key)) errors.push(`${key} is not allowed`);
  }
  if (file.$schema !== undefined && typeof file.$schema !== 'string') errors.push('$schema must be a string');
  if (file.format !== RUNTIME_FORMAT) errors.push(`format must be ${RUNTIME_FORMAT}`);
  if (typeof file.app !== 'string' || file.app.length === 0 || file.app.length > 200) {
    errors.push('app must be a string of 1 to 200 characters');
  }
  if (!Number.isSafeInteger(file.revision) || (file.revision as number) < 0) {
    errors.push('revision must be a whole number of 0 or more');
  }
  if (typeof file.updatedAt !== 'string' || !DATE_TIME.test(file.updatedAt) || Number.isNaN(Date.parse(file.updatedAt))) {
    errors.push('updatedAt must be an ISO 8601 date-time');
  }
  if (file.signature !== undefined && file.signature !== null && typeof file.signature !== 'string') {
    errors.push('signature must be a string or null');
  }
  if (!Array.isArray(file.modules)) {
    errors.push('modules must be an array');
  } else {
    const seen = new Set<string>();
    file.modules.forEach((m, i) => {
      if (isObject(m) && m.history !== undefined) errors.push(`modules[${i}].history is not allowed`);
      if (isObject(m) && m.$schema !== undefined) errors.push(`modules[${i}].$schema is not allowed`);
      const r = validateRecord(isObject(m) ? { ...m, history: undefined, $schema: undefined } : m);
      for (const e of r.errors) errors.push(`modules[${i}].${e}`);
      if (isObject(m) && typeof m.module === 'string') {
        if (seen.has(m.module)) errors.push(`modules[${i}].module must be unique`);
        seen.add(m.module);
      }
    });
  }
  return { ok: errors.length === 0, errors };
}

export function buildRuntimeFile(app: string, modules: RuntimeModule[]): RuntimeFile {
  const sorted = [...modules]
    .map(({ module, last, current, next, rollout, healthy, updatedAt }) => ({
      module,
      last,
      current,
      next,
      rollout,
      healthy,
      updatedAt,
    }))
    .sort((a, b) => (a.module < b.module ? -1 : a.module > b.module ? 1 : 0));
  const newest = sorted.reduce((max, m) => Math.max(max, Date.parse(m.updatedAt) || 0), 0);
  return {
    format: RUNTIME_FORMAT,
    app,
    revision: newest,
    updatedAt: new Date(newest).toISOString(),
    modules: sorted,
    signature: null,
  };
}
