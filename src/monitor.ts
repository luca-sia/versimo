import { checkHealth, type HealthChecks, type HealthFailure, type HealthObservation, type HealthResult } from './health.js';
import { validateRecord } from './validate.js';
import { VersimoError, type ModuleRecord } from './types.js';

/** Where the monitor reads and writes module records. */
export interface RecordStore {
  read(module: string): ModuleRecord | null | undefined | Promise<ModuleRecord | null | undefined>;
  write(record: ModuleRecord): void | Promise<void>;
}

export interface HealthAlert {
  module: string;
  /** ISO 8601 date-time of the check. */
  at: string;
  /** The version that failed. */
  version: string;
  rolledBack: boolean;
  /** The version users are on now. */
  current: string;
  failures: HealthFailure[];
  /** One line for people, also used as the Slack `text`. */
  text: string;
}

export interface MonitorOptions {
  store: RecordStore;
  /** Checks by module slug, or a function that returns them. */
  checks: Record<string, HealthChecks> | ((module: string) => HealthChecks | undefined);
  /** Your own measurements, or one from an adapter. Values here win over the URL check. */
  observe?: (module: string, record: ModuleRecord, checks: HealthChecks) => HealthObservation | Promise<HealthObservation>;
  /** A webhook URL that gets the alert as JSON (Slack works), or a function. */
  alert?: string | ((alert: HealthAlert) => void | Promise<void>);
  /**
   * Called before a check URL, each redirect from it, or the alert webhook is fetched. Return false to refuse the URL,
   * for example a loopback, private or metadata address. A hosted runner that takes URLs from
   * tenants must not pass them here and must set this.
   */
  allowUrl?: (url: string) => boolean | Promise<boolean>;
  /** Recorded as `by` in history. Default `versimo-health`. */
  by?: string;
  /** Time out for the check URL, in milliseconds. Default 5000. */
  urlTimeoutMs?: number;
  /** Called when a scheduled check throws. Default `console.warn`. */
  onError?: (module: string, error: unknown) => void;
  fetch?: typeof fetch;
  now?: () => Date | number;
}

export interface HealthReport extends HealthResult {
  module: string;
  observation: HealthObservation;
}

export interface HealthMonitor {
  /** Runs the checks for one module once. Rolls back, writes and alerts when current fails. */
  check(module: string): Promise<HealthReport>;
  /** Checks every module on a timer. Returns a function that stops it. */
  start(modules: string[], everyMs?: number): () => void;
}

function validateUrl(value: string, what: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new VersimoError('INVALID_INPUT', `${what} must be an http or https URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new VersimoError('INVALID_INPUT', `${what} must be an http or https URL`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new VersimoError('INVALID_INPUT', `${what} must not include a username or password`);
  }
}

function validateChecks(checks: HealthChecks): void {
  if (checks.url !== undefined) validateUrl(checks.url, 'url');
}

// The same limit fetch uses when it follows redirects itself.
const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function checkAllowed(url: string, what: string, allowUrl: MonitorOptions['allowUrl']): Promise<void> {
  if (allowUrl !== undefined && !(await allowUrl(url))) {
    throw new VersimoError('INVALID_INPUT', `${what} ${url} is not allowed`);
  }
}

/** Follows redirects one hop at a time, so every target passes the same checks as the check URL. */
async function urlStatus(
  f: typeof fetch,
  url: string,
  timeoutMs: number,
  allowUrl: MonitorOptions['allowUrl'],
): Promise<number> {
  await checkAllowed(url, 'url', allowUrl);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let target = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let res: Response;
      try {
        res = await f(target, { signal: ctrl.signal, redirect: 'manual' });
      } catch {
        return 0;
      }
      // A browser hides where a manual redirect points, so it cannot be checked.
      if (res.type === 'opaqueredirect') {
        throw new VersimoError('INVALID_INPUT', `url ${target} redirects. Set url to the final address.`);
      }
      const location = res.headers.get('location');
      if (!REDIRECT_STATUSES.has(res.status) || location === null) return res.status;
      const what = `url ${url} redirects to a target that`;
      let next: string;
      try {
        next = new URL(location, target).href;
      } catch {
        throw new VersimoError('INVALID_INPUT', `${what} is not a URL: ${location}`);
      }
      validateUrl(next, what);
      await checkAllowed(next, what, allowUrl);
      target = next;
    }
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

function alertText(a: Omit<HealthAlert, 'text'>): string {
  const checks = a.failures.map((f) => f.check).join(', ');
  const tail = a.rolledBack ? `Rolled back to ${a.current}.` : 'There is no last version to roll back to.';
  return `Versimo: ${a.module} ${a.version} failed its health checks (${checks}). ${tail}`;
}

export function createHealthMonitor(options: MonitorOptions): HealthMonitor {
  const now = () => new Date(options.now?.() ?? Date.now());
  const f = () => {
    const impl = options.fetch ?? globalThis.fetch;
    if (!impl) throw new VersimoError('SOURCE_ERROR', 'No fetch available. Pass the `fetch` option.');
    return impl;
  };
  const checksFor = (module: string) =>
    typeof options.checks === 'function' ? options.checks(module) : options.checks[module];
  // The version we last alerted about, per module, so a failure that cannot be rolled back alerts once.
  const alerted = new Map<string, string>();

  async function sendAlert(a: HealthAlert): Promise<void> {
    if (options.alert === undefined) return;
    if (typeof options.alert === 'function') return options.alert(a);
    validateUrl(options.alert, 'alert');
    if (options.allowUrl !== undefined && !(await options.allowUrl(options.alert))) {
      throw new VersimoError('INVALID_INPUT', `alert ${options.alert} is not allowed`);
    }
    const res = await f()(options.alert, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(a),
      redirect: 'manual',
    });
    if (!res.ok) throw new VersimoError('SOURCE_ERROR', `Alert webhook returned ${res.status}`);
  }

  async function check(module: string): Promise<HealthReport> {
    const record = await options.store.read(module);
    if (record === null || record === undefined) throw new VersimoError('NOT_FOUND', `No record for module "${module}"`);
    const valid = validateRecord(record);
    if (!valid.ok) throw new VersimoError('INVALID_RECORD', `Invalid record for "${module}": ${valid.errors.join('; ')}`);

    const checks = checksFor(module) ?? {};
    let observation: HealthObservation = {};
    // A refused or invalid URL, or a throwing `allowUrl` hook, fails closed without a fetch.
    // Its error is thrown after the other checks, so it never stops an error rate or latency rollback.
    let urlError: unknown = undefined;
    let urlFailed = false;
    if (checks.url !== undefined) {
      try {
        validateChecks(checks);
        observation.urlStatus = await urlStatus(f(), checks.url, options.urlTimeoutMs ?? 5000, options.allowUrl);
      } catch (err) {
        urlFailed = true;
        urlError = err;
      }
    }
    if (options.observe) observation = { ...observation, ...(await options.observe(module, record, checks)) };

    const at = now();
    const result = checkHealth(record, checks, observation, { now: at, by: options.by });
    if (result.rolledBack) await options.store.write(result.record);

    if (result.verdict.healthy) {
      // Without a completed URL check we cannot tell that the version has recovered.
      if (!urlFailed) alerted.delete(module);
    } else if (result.rolledBack || alerted.get(module) !== record.current) {
      alerted.set(module, record.current);
      const base = {
        module,
        at: at.toISOString(),
        version: record.current,
        rolledBack: result.rolledBack,
        current: result.record.current,
        failures: result.verdict.failures,
      };
      await sendAlert({ ...base, text: alertText(base) });
    }
    if (urlFailed) throw urlError;
    return { ...result, module, observation };
  }

  function start(modules: string[], everyMs = 60_000): () => void {
    const onError = options.onError ?? ((m, e) => console.warn(`versimo health check for ${m} failed:`, e));
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        for (const m of modules) {
          try {
            await check(m);
          } catch (err) {
            onError(m, err);
          }
        }
      } finally {
        running = false;
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), everyMs);
    return () => clearInterval(timer);
  }

  return { check, start };
}
