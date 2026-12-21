import { isSemver, compareSemver } from './semver.js';
import { draftNext, promote, setRollout } from './transitions.js';
import { VersimoError, type ModuleRecord, type TransitionOptions } from './types.js';
import { validateRecord } from './validate.js';

export type StorePlatform = 'ios' | 'android';

export interface ReleaseModule {
  module: string;
  /** The version of the module inside this store build. */
  version: string;
}

export interface ReleaseInput {
  /** The app version in the store, for example `4.2.0`. */
  release: string;
  platform: StorePlatform;
  modules: ReleaseModule[];
  /** The records of every module named in `modules`. */
  records: ModuleRecord[];
  /** Share of store users at each step. Default: Apple's phased release on iOS (one step a day), a staged rollout on Android (steps set by hand). Ends at 100. */
  storeSteps?: readonly number[];
  /** Share of the store release that must be reached before Versimo switches on. Default 100. */
  switchAfter?: number;
  /** Versimo rollout shares once switched on. Default 10, 50, 100. */
  switchSteps?: readonly number[];
}

/**
 * A risk the plan shows for one module. Each one degrades safely or leaves the holder empty, never crashes.
 * - `LAST_NOT_IN_APP_ALREADY`: a module that is already unhealthy keeps a last that the app no longer
 *   ships. The holder is empty (`NOT_IN_APP`) from the first day until the module is healthy again.
 * - `LAST_NOT_IN_APP`: an unchanged module keeps a last in its record that the app no longer ships.
 *   A rollback or an unhealthy mark sends users of this build to it, so the holder is empty (`NOT_IN_APP`).
 * - `LAST_NOT_IN_APP_DURING_SWITCH`: a changed module whose old last leaves the app. Until promote, a
 *   rollback or an unhealthy mark sends users of this build to that old last, so the holder is empty.
 * - `NEXT_NOT_IN_APP`: an unchanged module has a drafted next that the app does not ship. Users in its
 *   rollout fall back to current (`FALLBACK`).
 */
export type ReleaseWarning = 'LAST_NOT_IN_APP_ALREADY' | 'LAST_NOT_IN_APP' | 'LAST_NOT_IN_APP_DURING_SWITCH' | 'NEXT_NOT_IN_APP';

export interface ReleaseModulePlan {
  module: string;
  from: string;
  to: string;
  changed: boolean;
  /** The versions of this module inside the app: the new one, then the one kept as last. */
  ship: string[];
  /** The copy kept as last. Only a changed module keeps one. */
  keepLast: string | null;
  /** The old last copy that leaves the app. Only an unchanged module drops one. */
  dropLast: string | null;
  after: { last: string | null; current: string; next: string | null; rollout: number };
  /** Where a rollback sends users once the switch is done, and whether this app ships that version. Null when there is no last. */
  rollback: { to: string; inApp: boolean } | null;
  /** The risks for this module in this release, in a fixed order. Empty when there are none. */
  warnings: ReleaseWarning[];
}

export interface ReleasePlan {
  release: string;
  platform: StorePlatform;
  /** Native code goes through the store only. It is never fetched over the air. */
  overTheAir: false;
  /** `step` counts from 1. On iOS Apple moves one step a day. On Android each step is set in Play Console. */
  store: { steps: { step: number; percent: number }[] };
  switchOn: { after: { store: number }; steps: number[] };
  modules: ReleaseModulePlan[];
  /** The module records after the dry run. The input records are not changed. */
  records: ModuleRecord[];
}

export const IOS_STORE_STEPS: readonly number[] = Object.freeze([1, 2, 5, 10, 20, 50, 100]);
export const ANDROID_STORE_STEPS: readonly number[] = Object.freeze([1, 5, 20, 50, 100]);
export const SWITCH_STEPS: readonly number[] = Object.freeze([10, 50, 100]);

const refuse = (message: string) => new VersimoError('INVALID_INPUT', message);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Checks the step list and returns a copy, so a caller that edits the plan never edits the input or the defaults. */
function steps(name: string, value: readonly number[], min: number): number[] {
  const ok =
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((n, i) => Number.isInteger(n) && n >= min && n <= 100 && (i === 0 || n > value[i - 1]!));
  if (!ok) throw refuse(`${name} must be rising whole numbers from ${min} to 100`);
  if (value[value.length - 1] !== 100) throw refuse(`${name} must end at 100`);
  return [...value];
}

/** Checks each record with `validateRecord`. Fields it does not know, such as extra API fields, are ignored. */
function checkRecords(value: unknown): ModuleRecord[] {
  if (!Array.isArray(value)) throw refuse('records must be a list of module records');
  const seen = new Set<string>();
  value.forEach((r: unknown, i) => {
    if (!isObject(r)) throw new VersimoError('INVALID_RECORD', `records[${i}]: record must be an object`);
    const { module, last, current, next, rollout, healthy, updatedAt, history } = r;
    const checked = validateRecord({ module, last, current, next, rollout, healthy, updatedAt, ...(history === undefined ? {} : { history }) });
    if (!checked.ok) throw new VersimoError('INVALID_RECORD', `records[${i}]: ${checked.errors.join('; ')}`);
    if (seen.has(module as string)) throw refuse(`records name ${module as string} twice`);
    seen.add(module as string);
  });
  return value as ModuleRecord[];
}

function checkModules(value: unknown): ReleaseModule[] {
  if (!Array.isArray(value) || value.length === 0) throw refuse('modules must name at least one module');
  value.forEach((m: unknown, i) => {
    if (!isObject(m) || typeof m.module !== 'string' || typeof m.version !== 'string') {
      throw refuse(`modules[${i}] must be { module, version } with both strings`);
    }
  });
  return value as ReleaseModule[];
}

/**
 * A dry run of a native release: the phased store release, then the switch by Versimo.
 * A changed module goes through draft, the switch steps and promote, so its old current
 * becomes last and ships in the app. An unchanged module ships no last copy, but its record
 * keeps its last: the plan says so in `rollback` and `warnings`.
 */
export function planRelease(input: ReleaseInput, opts: TransitionOptions = {}): ReleasePlan {
  if (!isObject(input)) throw refuse('release input must be an object');
  if (typeof input.release !== 'string' || input.release.trim() === '') throw refuse('release must be the app version');
  if (input.platform !== 'ios' && input.platform !== 'android') throw refuse('platform must be ios or android');
  const named = checkModules(input.modules);
  const inputRecords = checkRecords(input.records);
  const storeSteps = steps('storeSteps', input.storeSteps ?? (input.platform === 'ios' ? IOS_STORE_STEPS : ANDROID_STORE_STEPS), 1);
  const switchSteps = steps('switchSteps', input.switchSteps ?? SWITCH_STEPS, 1);
  const switchAfter = input.switchAfter ?? 100;
  if (!Number.isInteger(switchAfter) || switchAfter < 1 || switchAfter > 100) {
    throw refuse('switchAfter must be a whole number from 1 to 100');
  }

  const seen = new Set<string>();
  const byModule = new Map(inputRecords.map((r) => [r.module, r]));
  const records = [...inputRecords];
  const modules: ReleaseModulePlan[] = [];

  for (const { module, version } of named) {
    if (seen.has(module)) throw refuse(`${module} is named twice`);
    seen.add(module);
    const record = byModule.get(module);
    if (!record) throw new VersimoError('NOT_FOUND', `No record for module ${module}`);
    if (!isSemver(version)) throw refuse(`Invalid semver for ${module}: ${version}`);
    const changed = version !== record.current;
    if (changed && compareSemver(version, record.current) < 0) {
      throw refuse(`${module} ${version} must be greater than current ${record.current}`);
    }
    let after = record;
    if (changed) {
      after = draftNext(after, version, opts);
      for (const n of switchSteps) after = setRollout(after, n, opts);
      after = promote(after, opts);
      records[records.indexOf(record)] = after;
    }
    modules.push({
      module,
      from: record.current,
      to: version,
      changed,
      ship: changed ? [version, record.current] : [record.current],
      keepLast: changed ? record.current : null,
      dropLast: changed ? null : record.last,
      after: { last: after.last, current: after.current, next: after.next, rollout: after.rollout },
      rollback: after.last === null ? null : { to: after.last, inApp: changed },
      warnings: [
        ...(record.last === null
          ? []
          : [(!record.healthy ? 'LAST_NOT_IN_APP_ALREADY' : changed ? 'LAST_NOT_IN_APP_DURING_SWITCH' : 'LAST_NOT_IN_APP') as ReleaseWarning]),
        ...(!changed && record.next !== null ? ['NEXT_NOT_IN_APP' as const] : []),
      ],
    });
  }

  return {
    release: input.release,
    platform: input.platform,
    overTheAir: false,
    store: { steps: storeSteps.map((percent, i) => ({ step: i + 1, percent })) },
    switchOn: { after: { store: switchAfter }, steps: switchSteps },
    modules,
    records,
  };
}
