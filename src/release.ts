import { isSemver, compareSemver } from './semver.js';
import { draftNext, promote, setRollout } from './transitions.js';
import { VersimoError, type ModuleRecord, type TransitionOptions } from './types.js';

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
  /** Share of store users per day. Default: Apple's phased release on iOS, a staged rollout on Android. Ends at 100. */
  storeSteps?: number[];
  /** Share of the store release that must be reached before Versimo switches on. Default 100. */
  switchAfter?: number;
  /** Versimo rollout shares once switched on. Default 10, 50, 100. */
  switchSteps?: number[];
}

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
}

export interface ReleasePlan {
  release: string;
  platform: StorePlatform;
  /** Native code goes through the store only. It is never fetched over the air. */
  overTheAir: false;
  store: { steps: { day: number; percent: number }[] };
  switchOn: { after: { store: number }; steps: number[] };
  modules: ReleaseModulePlan[];
  /** The module records after the dry run. The input records are not changed. */
  records: ModuleRecord[];
}

export const IOS_STORE_STEPS = [1, 2, 5, 10, 20, 50, 100];
export const ANDROID_STORE_STEPS = [1, 5, 20, 50, 100];
export const SWITCH_STEPS = [10, 50, 100];

const refuse = (message: string) => new VersimoError('INVALID_INPUT', message);

function steps(name: string, value: number[], min: number): number[] {
  const ok =
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((n, i) => Number.isInteger(n) && n >= min && n <= 100 && (i === 0 || n > value[i - 1]!));
  if (!ok) throw refuse(`${name} must be rising whole numbers from ${min} to 100`);
  if (value[value.length - 1] !== 100) throw refuse(`${name} must end at 100`);
  return value;
}

/**
 * A dry run of a native release: the phased store release, then the switch by Versimo.
 * A changed module goes through draft, the switch steps and promote, so its old current
 * becomes last and ships in the app. An unchanged module keeps no last copy.
 */
export function planRelease(input: ReleaseInput, opts: TransitionOptions = {}): ReleasePlan {
  if (typeof input.release !== 'string' || input.release.trim() === '') throw refuse('release must be the app version');
  if (input.platform !== 'ios' && input.platform !== 'android') throw refuse('platform must be ios or android');
  if (!Array.isArray(input.modules) || input.modules.length === 0) throw refuse('modules must name at least one module');
  const storeSteps = steps('storeSteps', input.storeSteps ?? (input.platform === 'ios' ? IOS_STORE_STEPS : ANDROID_STORE_STEPS), 1);
  const switchSteps = steps('switchSteps', input.switchSteps ?? SWITCH_STEPS, 1);
  const switchAfter = input.switchAfter ?? 100;
  if (!Number.isInteger(switchAfter) || switchAfter < 1 || switchAfter > 100) {
    throw refuse('switchAfter must be a whole number from 1 to 100');
  }

  const seen = new Set<string>();
  const byModule = new Map(input.records.map((r) => [r.module, r]));
  const records = [...input.records];
  const modules: ReleaseModulePlan[] = [];

  for (const { module, version } of input.modules) {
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
    });
  }

  return {
    release: input.release,
    platform: input.platform,
    overTheAir: false,
    store: { steps: storeSteps.map((percent, i) => ({ day: i + 1, percent })) },
    switchOn: { after: { store: switchAfter }, steps: switchSteps },
    modules,
    records,
  };
}
