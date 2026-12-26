import {
  bucketFor,
  checkHealth,
  compareSemver,
  draftNext,
  isSemver,
  promote,
  resolve,
  rollback,
  setRollout,
  validateRecord,
  validateRuntimeFile,
  buildRuntimeFile,
  createRuntime,
  matchRoute,
  planRelease,
  resolveRegistry,
  validateRegistry,
  VersimoError,
  type RegistryRecord,
  type ModuleRecord,
  type RuntimeFetchResult,
  type RuntimeFile,
} from '../src/index.js';
import { rolloutFromFlag } from '../src/posthog.js';

const NOW = '2026-04-01T10:00:00.000Z';

const record = (o: Record<string, unknown> = {}): ModuleRecord =>
  ({
    module: 'billing',
    last: '2.3.1',
    current: '2.4.0',
    next: '2.5.0',
    rollout: 10,
    healthy: true,
    updatedAt: '2026-03-12T09:30:00Z',
    ...o,
  }) as ModuleRecord;

function buckets() {
  const pairs: [string, string][] = [
    ['billing', 'user-42'],
    ['billing', 'alice'],
    ['billing', 'bob'],
    ['billing', ''],
    ['', 'user-42'],
    ['', ''],
    ['sign-in', 'user-42'],
    ['search', 'user-42'],
    ['checkout', 'user-42'],
    ['a', 'b'],
    ['a-b', 'c'],
    ['a', 'b-c'],
    ['billing', '0'],
    ['billing', '123456'],
    ['billing', 'user\n'],
    ['billing', ' user'],
    ['billing', 'a\u0000b'],
    ['billing', 'é'],
    ['billing', 'é'],
    ['billing', 'ß'],
    ['billing', '😀'],
    ['billing', '👨‍👩‍👧'],
    ['billing', '🇬🇧'],
    ['billing', '日本語'],
    ['billing', '用户-123'],
    ['billing', 'Привет'],
    ['billing', 'مرحبا'],
    ['billing', '\u{10FFFF}'],
    ['billing', 'x'.repeat(1000)],
    ['billing', 'é'.repeat(300)],
    ['sign-in', '日本語'],
    ['search', '😀'],
    ['é', 'user-42'],
  ];
  for (let i = 0; i < 10; i++) pairs.push(['billing', `user-${i}`]);
  return pairs.map(([module, userId]) => ({ module, userId, bucket: bucketFor(module, userId) }));
}

function resolves() {
  const cases: { name: string; record: ModuleRecord; userId: string | null; expected: unknown }[] = [];
  const add = (name: string, rec: ModuleRecord, userId: string | null) =>
    cases.push({ name, record: rec, userId, expected: resolve(rec, userId === null ? {} : { userId }) });

  for (let i = 0; i < 12; i++) add(`rollout 50, user-${i}`, record({ rollout: 50 }), `user-${i}`);
  add('rollout 0 never reaches next', record({ rollout: 0 }), 'user-1');
  add('rollout 100 always reaches next', record({ rollout: 100 }), 'user-1');
  add('rollout 100 with unicode id', record({ rollout: 100 }), '日本語');
  add('no next, rollout 0', record({ next: null, rollout: 0 }), 'user-1');
  add('no last, no next', record({ last: null, next: null, rollout: 0 }), 'user-1');
  add('no user id (null)', record(), null);
  add('empty user id', record(), '');
  add('unhealthy falls back to last', record({ healthy: false }), 'user-1');
  add('unhealthy beats rollout 100', record({ healthy: false, rollout: 100 }), 'user-1');
  add('unhealthy with no last stays on current', record({ healthy: false, last: null }), 'user-1');
  add('unhealthy with no user', record({ healthy: false }), null);
  add('rollout 0 misses bucket 0', record({ rollout: 0 }), 'ünïcode-用户');
  add('rollout 1 reaches bucket 0', record({ rollout: 1 }), 'ünïcode-用户');
  add('rollout 99 misses bucket 99', record({ rollout: 99 }), '👨‍👩‍👧');
  add('rollout 100 reaches bucket 99', record({ rollout: 100 }), '👨‍👩‍👧');
  add('rollout 33 misses bucket 33', record({ rollout: 33 }), 'user-42');
  add('rollout 34 reaches bucket 33', record({ rollout: 34 }), 'user-42');
  add('rollout 100 with no user id (null)', record({ rollout: 100 }), null);
  add('rollout 100 with empty user id', record({ rollout: 100 }), '');
  add('rollout 50 with NFC accented id', record({ rollout: 50 }), '\u00e9');
  add('rollout 50 with NFD accented id', record({ rollout: 50 }), 'e\u0301');
  add('prerelease versions healthy at rollout 100', record({ last: '2.4.0-rc.1', current: '2.4.0', next: '2.5.0-beta.1', rollout: 100 }), 'user-1');
  add('prerelease versions unhealthy falls back to last', record({ last: '2.4.0-rc.1', current: '2.4.0', next: '2.5.0-beta.1', rollout: 100, healthy: false }), 'user-1');
  add('unhealthy with no last and no user stays on current', record({ healthy: false, last: null }), null);
  return cases;
}

type Op = 'promote' | 'rollback' | 'setRollout' | 'draftNext';

function transitions() {
  const cases: unknown[] = [];
  const add = (
    name: string,
    op: Op,
    rec: ModuleRecord,
    args: Record<string, unknown> = {},
    by?: string,
    reason?: string,
  ) => {
    const opts: { now: string; by?: string; patch?: boolean; reason?: string } = { now: NOW };
    if (by !== undefined) opts.by = by;
    if (reason !== undefined) opts.reason = reason;
    if (args.patch) opts.patch = true;
    const c: Record<string, unknown> = { name, op, args, record: rec, now: NOW };
    if (by !== undefined) c.by = by;
    if (reason !== undefined) c.reason = reason;
    try {
      let out: ModuleRecord;
      if (op === 'promote') out = promote(rec, opts);
      else if (op === 'rollback') out = rollback(rec, opts);
      else if (op === 'setRollout') out = setRollout(rec, args.n as number, opts);
      else out = draftNext(rec, args.version as string, opts);
      c.expected = out;
    } catch (err) {
      if (!(err instanceof VersimoError)) throw err;
      c.error = err.code;
    }
    cases.push(c);
  };
  const hist = [{ at: '2026-03-12T09:30:00.000Z', action: 'promote', from: '2.3.1', to: '2.4.0', by: 'sam' }];

  add('promote', 'promote', record({ rollout: 100 }), {}, 'alex');
  add('promote without by', 'promote', record());
  add('promote clears unhealthy', 'promote', record({ healthy: false }));
  add('promote appends to history', 'promote', record({ history: hist }), {}, 'alex');
  add('promote with no last', 'promote', record({ last: null }));
  add('promote with empty next', 'promote', record({ next: null, rollout: 0 }));
  add('promote keeps $schema', 'promote', record({ $schema: 'https://versimo.dev/schema/module-record.schema.json' }));

  add('rollback', 'rollback', record(), {}, 'alex');
  add('rollback clears unhealthy', 'rollback', record({ healthy: false, next: null, rollout: 0 }));
  add('rollback without last', 'rollback', record({ last: null }));
  add('rollback appends to history', 'rollback', record({ history: hist }));
  add('rollback with a reason', 'rollback', record(), {}, 'alex', 'error rate too high');
  add('promote with a reason', 'promote', record(), {}, undefined, 'UAT signed off');

  add('setRollout 25', 'setRollout', record(), { n: 25 }, 'alex');
  add('setRollout 100', 'setRollout', record(), { n: 100 });
  add('setRollout 0', 'setRollout', record(), { n: 0 });
  add('setRollout 0 with no next', 'setRollout', record({ next: null, rollout: 0 }), { n: 0 });
  add('setRollout above 0 with no next', 'setRollout', record({ next: null, rollout: 0 }), { n: 5 });
  add('setRollout 101', 'setRollout', record(), { n: 101 });
  add('setRollout -1', 'setRollout', record(), { n: -1 });
  add('setRollout 1.5', 'setRollout', record(), { n: 1.5 });
  add('setRollout appends to history', 'setRollout', record({ history: hist }), { n: 40 });

  add('draftNext', 'draftNext', record({ next: null, rollout: 0 }), { version: '2.6.0' }, 'alex');
  add('draftNext replaces next and resets rollout', 'draftNext', record(), { version: '2.7.0' });
  add('draftNext patch', 'draftNext', record({ healthy: false }), { version: '2.4.1', patch: true }, 'health-check');
  add('draftNext prerelease above current', 'draftNext', record({ next: null, rollout: 0 }), { version: '2.5.0-beta.1' });
  add('draftNext equal to current', 'draftNext', record(), { version: '2.4.0' });
  add('draftNext below current', 'draftNext', record(), { version: '2.3.0' });
  add('draftNext prerelease of current', 'draftNext', record(), { version: '2.4.0-rc.1' });
  add('draftNext not semver', 'draftNext', record(), { version: 'v2.6.0' });
  add('draftNext empty', 'draftNext', record(), { version: '' });
  add('draftNext appends to history', 'draftNext', record({ history: hist }), { version: '3.0.0' });
  return cases;
}

function healths() {
  const cases: Record<string, unknown>[] = [];
  const add = (
    name: string,
    checks: Record<string, unknown>,
    observation: Record<string, unknown>,
    rec: ModuleRecord = record(),
    by?: string,
  ) => {
    const c: Record<string, unknown> = { name, record: rec, checks, observation, now: NOW };
    if (by !== undefined) c.by = by;
    try {
      const opts: { now: string; by?: string } = { now: NOW };
      if (by !== undefined) opts.by = by;
      c.expected = checkHealth(rec, checks, observation, opts);
    } catch (err) {
      if (!(err instanceof VersimoError)) throw err;
      c.error = err.code;
    }
    cases.push(c);
  };
  const all = { maxErrorRate: 0.05, maxLatencyMs: 800, url: 'https://billing.example.com/health' };

  add('no checks is healthy', {}, { requests: 100, errors: 100, latencyMs: 9000, urlStatus: 500 });
  add('all passing', all, { requests: 1000, errors: 50, latencyMs: 800, urlStatus: 204 });
  add('error rate at the limit passes', { maxErrorRate: 0.05 }, { requests: 20, errors: 1 });
  add('error rate above the limit rolls back', { maxErrorRate: 0.05 }, { requests: 40, errors: 3 });
  add('error rate one third', { maxErrorRate: 0.3 }, { requests: 3, errors: 1 });
  add('error rate limit 0 fails on one error', { maxErrorRate: 0 }, { requests: 1000, errors: 1 });
  add('error rate limit 1 never fails', { maxErrorRate: 1 }, { requests: 10, errors: 10 });
  add('error rate skipped below minRequests', { maxErrorRate: 0.05, minRequests: 50 }, { requests: 49, errors: 49 });
  add('error rate judged at minRequests', { maxErrorRate: 0.05, minRequests: 50 }, { requests: 50, errors: 3 });
  add('error rate skipped with no requests', { maxErrorRate: 0.05 }, { requests: 0, errors: 0 });
  add('minRequests 0 still needs one request', { maxErrorRate: 0, minRequests: 0 }, { requests: 0, errors: 0 });
  add('error rate skipped without errors', { maxErrorRate: 0.05 }, { requests: 100 });
  add('error rate skipped without requests', { maxErrorRate: 0.05 }, { errors: 5 });
  add('latency at the limit passes', { maxLatencyMs: 800 }, { latencyMs: 800 });
  add('latency above the limit rolls back', { maxLatencyMs: 800 }, { latencyMs: 800.5 });
  add('latency skipped when not measured', { maxLatencyMs: 800 }, { requests: 10 });
  add('url 200 passes', { url: all.url }, { urlStatus: 200 });
  add('url 299 passes', { url: all.url }, { urlStatus: 299 });
  add('url 300 fails', { url: all.url }, { urlStatus: 300 });
  add('url 199 fails', { url: all.url }, { urlStatus: 199 });
  add('url 503 fails', { url: all.url }, { urlStatus: 503 });
  add('url unreachable fails', { url: all.url }, { urlStatus: 0 });
  add('url skipped when not measured', { url: all.url }, {});
  add('measured but not checked is ignored', {}, { latencyMs: 5000 });
  add('every check fails, in order', all, { requests: 10, errors: 9, latencyMs: 2000, urlStatus: 500 });
  add('failure records by', { maxLatencyMs: 100 }, { latencyMs: 200 }, record(), 'ops-bot');
  add('failure appends to history', { maxLatencyMs: 100 }, { latencyMs: 200 }, record({
    history: [{ at: '2026-03-12T09:30:00.000Z', action: 'promote', from: '2.3.1', to: '2.4.0' }],
  }));
  add('failure with no last leaves the record', { maxLatencyMs: 100 }, { latencyMs: 200 }, record({ last: null }));
  add('failure while unhealthy still rolls back', { maxLatencyMs: 100 }, { latencyMs: 200 }, record({ healthy: false }));
  add('passing leaves an unhealthy record alone', { maxLatencyMs: 100 }, { latencyMs: 50 }, record({ healthy: false }));
  add('failure drops next and rollout', { maxErrorRate: 0.01 }, { requests: 100, errors: 2 }, record({ rollout: 60 }));

  add('maxErrorRate above 1', { maxErrorRate: 1.5 }, {});
  add('maxErrorRate below 0', { maxErrorRate: -0.1 }, {});
  add('maxErrorRate not a number', { maxErrorRate: '0.1' }, {});
  add('maxLatencyMs below 0', { maxLatencyMs: -1 }, {});
  add('url empty', { url: '' }, {});
  add('minRequests fractional', { minRequests: 1.5 }, {});
  add('requests fractional', {}, { requests: 2.5 });
  add('errors below 0', {}, { errors: -1 });
  add('errors above requests', {}, { requests: 1, errors: 2 });
  add('latencyMs below 0', {}, { latencyMs: -5 });
  add('urlStatus fractional', {}, { urlStatus: 200.5 });
  return cases;
}

const field = (message: string) => message.split(' ')[0] as string;

function validations() {
  const cases: { name: string; record: unknown; ok: boolean; errors: string[] }[] = [];
  const add = (name: string, rec: unknown) => {
    const r = validateRecord(rec);
    cases.push({ name, record: rec, ok: r.ok, errors: r.errors.map(field) });
  };
  const without = (key: string) => {
    const r: Record<string, unknown> = { ...record() };
    delete r[key];
    return r;
  };
  const entry = (o: Record<string, unknown> = {}) => ({
    at: '2026-03-12T09:30:00Z',
    action: 'promote',
    from: '2.3.1',
    to: '2.4.0',
    ...o,
  });

  add('valid', record());
  add('valid with no last and no next', record({ last: null, next: null, rollout: 0 }));
  add('valid with $schema and history', record({ $schema: 'x', history: [entry(), entry({ by: 'alex', from: null })] }));
  add('valid with empty history', record({ history: [] }));
  add('valid prerelease and build', record({ next: '2.5.0-rc.1+build.5' }));
  add('valid rollout 0 and 100', record({ rollout: 100 }));
  add('valid offset date', record({ updatedAt: '2026-03-12T09:30:00.123+01:00' }));

  add('null', null);
  add('array', []);
  add('string', 'billing');
  add('number', 7);
  add('empty object', {});

  add('unknown key', record({ extra: 1 }));
  add('missing module', without('module'));
  add('missing last', without('last'));
  add('missing next', without('next'));
  add('missing history is fine', without('history'));
  add('$schema not a string', record({ $schema: 3 }));

  add('module upper case', record({ module: 'Billing' }));
  add('module empty', record({ module: '' }));
  add('module with trailing newline', record({ module: 'billing\n' }));
  add('module with underscore', record({ module: 'sign_in' }));
  add('module with leading hyphen', record({ module: '-billing' }));
  add('module with double hyphen', record({ module: 'a--b' }));
  add('module not a string', record({ module: 5 }));

  add('current with leading zero', record({ current: '02.4.0' }));
  add('current two parts', record({ current: '2.4' }));
  add('current with v prefix', record({ current: 'v2.4.0' }));
  add('current with trailing newline', record({ current: '2.4.0\n' }));
  add('current with empty prerelease', record({ current: '2.4.0-' }));
  add('current null', record({ current: null }));
  add('last not semver', record({ last: 'old' }));
  add('next not semver', record({ next: '1' }));
  add('prerelease numeric with leading zero', record({ next: '2.5.0-01' }));
  add('unicode digits are not digits', record({ current: '٢.٤.٠' }));

  add('rollout 101', record({ rollout: 101 }));
  add('rollout -1', record({ rollout: -1 }));
  add('rollout 1.5', record({ rollout: 1.5 }));
  add('rollout string', record({ rollout: '10' }));
  add('rollout true', record({ rollout: true }));
  add('rollout null', record({ rollout: null }));
  add('healthy string', record({ healthy: 'true' }));
  add('healthy missing', without('healthy'));

  add('updatedAt date only', record({ updatedAt: '2026-03-12' }));
  add('updatedAt without zone', record({ updatedAt: '2026-03-12T09:30:00' }));
  add('updatedAt with space', record({ updatedAt: '2026-03-12 09:30:00Z' }));
  add('updatedAt month 13', record({ updatedAt: '2026-13-01T00:00:00Z' }));
  add('updatedAt day 32', record({ updatedAt: '2026-01-32T00:00:00Z' }));
  add('updatedAt hour 25', record({ updatedAt: '2026-03-12T25:00:00Z' }));
  add('updatedAt minute 60', record({ updatedAt: '2026-03-12T09:60:00Z' }));
  add('updatedAt second 60', record({ updatedAt: '2026-03-12T09:30:60Z' }));
  add('updatedAt 24:00:00 is accepted', record({ updatedAt: '2026-03-12T24:00:00Z' }));
  add('updatedAt 24:00:00.000 is accepted', record({ updatedAt: '2026-03-12T24:00:00.000Z' }));
  add('updatedAt 24:00:00.001', record({ updatedAt: '2026-03-12T24:00:00.001Z' }));
  add('updatedAt 24:00:01', record({ updatedAt: '2026-03-12T24:00:01Z' }));
  add('updatedAt offset +23:59', record({ updatedAt: '2026-03-12T09:30:00+23:59' }));
  add('updatedAt offset +24:00', record({ updatedAt: '2026-03-12T09:30:00+24:00' }));
  add('updatedAt offset minutes 60', record({ updatedAt: '2026-03-12T09:30:00+00:60' }));
  add('updatedAt day 30 of February is accepted', record({ updatedAt: '2026-02-30T00:00:00Z' }));
  add('updatedAt with trailing newline', record({ updatedAt: '2026-03-12T09:30:00Z\n' }));
  add('updatedAt lower case z', record({ updatedAt: '2026-03-12T09:30:00z' }));
  add('updatedAt number', record({ updatedAt: 1773307800 }));
  add('updatedAt missing', without('updatedAt'));

  add('history not an array', record({ history: {} }));
  add('history entry not an object', record({ history: [1] }));
  add('history entry unknown key', record({ history: [entry({ why: 'x' })] }));
  add('history entry bad date', record({ history: [entry({ at: 'yesterday' })] }));
  add('history entry bad action', record({ history: [entry({ action: 'delete' })] }));
  add('history entry from a number', record({ history: [entry({ from: 2 })] }));
  add('history entry to missing', record({ history: [{ at: '2026-03-12T09:30:00Z', action: 'draft', from: null }] }));
  add('history entry by a number', record({ history: [entry({ by: 7 })] }));
  add('history entry with a reason', record({ history: [entry({ action: 'rollback', reason: 'health: errorRate' })] }));
  add('history entry reason a number', record({ history: [entry({ reason: 7 })] }));
  add('history second entry bad', record({ history: [entry(), entry({ action: 'x', at: 'y' })] }));

  add('next equal to current', record({ next: '2.4.0' }));
  add('next below current', record({ next: '2.3.0' }));
  add('next prerelease of current', record({ next: '2.4.0-rc.1' }));
  add('next differs from current only in build metadata', record({ current: '2.4.0+a', next: '2.4.0+b' }));
  add('valid prerelease last of current', record({ last: '2.4.0-rc.1', current: '2.4.0' }));
  add('valid large numeric prerelease ordering', record({ last: '1.0.0-9007199254740992', current: '1.0.0-9007199254740993', next: '1.0.0-9007199254740994' }));
  add('next below current with large numeric prerelease', record({ last: null, current: '1.0.0-9007199254740993', next: '1.0.0-9007199254740992' }));
  add('last equal to current', record({ last: '2.4.0' }));
  add('last above current', record({ last: '3.0.0' }));
  add('rollout above 0 with no next', record({ next: null, rollout: 5 }));
  add('several errors at once', { module: 'X', last: 1, current: 'x', next: 2, rollout: 200, healthy: 0, updatedAt: 'no', extra: true });
  add('ordering is skipped when fields are invalid', record({ rollout: 'x', next: '1.0.0' }));
  return cases;
}

function semvers() {
  const compare: { a: string; b: string; expected: number }[] = [];
  const pairs: [string, string][] = [
    ['1.0.0', '1.0.0'],
    ['1.0.0', '2.0.0'],
    ['2.0.0', '1.0.0'],
    ['1.2.0', '1.10.0'],
    ['1.0.9', '1.0.10'],
    ['1.0.0-alpha', '1.0.0'],
    ['1.0.0', '1.0.0-alpha'],
    ['1.0.0-alpha', '1.0.0-alpha.1'],
    ['1.0.0-alpha.1', '1.0.0-alpha.beta'],
    ['1.0.0-alpha.beta', '1.0.0-beta'],
    ['1.0.0-beta', '1.0.0-beta.2'],
    ['1.0.0-beta.2', '1.0.0-beta.11'],
    ['1.0.0-beta.11', '1.0.0-rc.1'],
    ['1.0.0-rc.1', '1.0.0'],
    ['1.0.0-1', '1.0.0-a'],
    ['1.0.0-a', '1.0.0-B'],
    ['1.0.0+build.1', '1.0.0+build.2'],
    ['1.0.0-rc.1+a', '1.0.0-rc.1+b'],
    ['0.0.0', '0.0.1'],
    ['99999999999999999999.0.0', '1.0.0'],
    ['1.0.0-9007199254740992', '1.0.0-9007199254740993'],
    ['9007199254740992.0.0', '9007199254740993.0.0'],
    ['99999999999999999998.0.0', '99999999999999999999.0.0'],
  ];
  for (const [a, b] of pairs) {
    compare.push({ a, b, expected: compareSemver(a, b) });
    if (a !== b) compare.push({ a: b, b: a, expected: compareSemver(b, a) });
  }
  const values = [
    '0.0.0', '1.2.3', '10.20.30', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-0.3.7', '1.0.0-x.7.z.92', '1.0.0-x-y-z.--',
    '1.0.0+20130313144700', '1.0.0-beta+exp.sha.5114f85', '1.0.0+21AF26D3--117B344092BD', '1.0.0-0A.is.legal',
    '', '1', '1.2', '1.2.3.4', '01.2.3', '1.02.3', '1.2.03', 'v1.2.3', '1.2.3-', '1.2.3+', '1.2.3-01', '1.2.3-a..b',
    '1.2.3-a.', '1.2.3+a..b', '1.2.3-é', ' 1.2.3', '1.2.3 ', '1.2.3\n', '1.2.-3', '١.٢.٣',
  ];
  return { compare, valid: values.map((value) => ({ value, valid: isSemver(value) })) };
}

function posthogFlags() {
  const flag = (enabled: unknown, payload?: unknown) =>
    payload === undefined ? { key: 'versimo-billing', enabled } : { key: 'versimo-billing', enabled, metadata: { payload } };
  const cases: [string, unknown][] = [
    ['no flag', null],
    ['flag off', flag(false)],
    ['flag off ignores payload', flag(false, '{"rollout":50}')],
    ['flag on, no payload', flag(true)],
    ['payload as JSON string', flag(true, '{"rollout":25}')],
    ['payload as object', flag(true, { rollout: 25 })],
    ['rollout 0', flag(true, '{"rollout":0}')],
    ['rollout 100', flag(true, '{"rollout":100}')],
    ['rollout 101 is ignored', flag(true, '{"rollout":101}')],
    ['rollout -1 is ignored', flag(true, '{"rollout":-1}')],
    ['rollout 25.0 counts as 25', flag(true, '{"rollout":25.0}')],
    ['rollout true is ignored', flag(true, '{"rollout":true}')],
    ['rollout 12.5 is ignored', flag(true, '{"rollout":12.5}')],
    ['rollout as text is ignored', flag(true, '{"rollout":"25"}')],
    ['payload not JSON', flag(true, 'rollout 25')],
    ['payload is a number', flag(true, '25')],
    ['payload has no rollout', flag(true, '{"share":25}')],
    ['payload null', flag(true, null)],
    ['whole record as payload', flag(true, JSON.stringify(record({ rollout: 30 })))],
    ['extra payload fields', flag(true, '{"rollout":40,"note":"Friday"}')],
    ['enabled missing', { key: 'versimo-billing', metadata: { payload: '{"rollout":25}' } }],
    ['enabled as text', flag('true', '{"rollout":25}')],
  ];
  return cases.map(([name, f]) => ({ name, flag: f, rollout: rolloutFromFlag(f) }));
}

const runtimeModule = (o: Record<string, unknown> = {}) => {
  const { history: _h, $schema: _s, ...m } = record(o) as ModuleRecord & { $schema?: string };
  return m;
};

const runtimeFile = (o: Record<string, unknown> = {}, modules = [runtimeModule()]): RuntimeFile =>
  ({
    format: 1,
    app: 'shop',
    revision: Date.parse('2026-03-12T09:30:00Z'),
    updatedAt: '2026-03-12T09:30:00.000Z',
    signature: null,
    modules,
    ...o,
  }) as RuntimeFile;

const registry = (o: Record<string, unknown> = {}): RegistryRecord =>
  ({
    format: 1,
    registry: 'shop-app',
    updatedAt: '2026-03-12T09:30:00Z',
    routes: [
      { path: '/', holder: 'home' },
      { path: '/orders', holder: 'orders' },
      { path: '/orders/:id', holder: 'order' },
      { path: '/help/*', holder: 'help' },
    ],
    holders: [
      { holder: 'home', module: 'home-feed' },
      { holder: 'orders', module: 'billing' },
      { holder: 'order', module: 'billing', props: { layout: 'detail' } },
      { holder: 'help', module: 'help-pages', version: '1.0.0' },
    ],
    ...o,
  }) as RegistryRecord;

function registryValidations() {
  const cases: { name: string; registry: unknown; ok: boolean; errors: string[] }[] = [];
  const add = (name: string, r: unknown) => {
    const v = validateRegistry(r);
    cases.push({ name, registry: r, ok: v.ok, errors: v.errors.map(field) });
  };
  const without = (key: string) => {
    const r: Record<string, unknown> = { ...registry() };
    delete r[key];
    return r;
  };
  const withRoute = (route: unknown) => registry({ routes: [...registry().routes, route] });
  const withHolder = (holder: unknown) => registry({ holders: [...registry().holders, holder] });
  add('valid', registry());
  add('valid with $schema', registry({ $schema: 'x' }));
  add('valid with no routes', registry({ routes: [] }));
  add('valid with no holders or routes', registry({ routes: [], holders: [] }));
  add('not an object', [registry()]);
  add('null', null);
  add('unknown key', registry({ extra: 1 }));
  add('$schema not a string', registry({ $schema: 1 }));
  add('format 2', registry({ format: 2 }));
  add('format missing', without('format'));
  add('registry not a slug', registry({ registry: 'Shop App' }));
  add('registry missing', without('registry'));
  add('updatedAt not a date', registry({ updatedAt: 'yesterday' }));
  add('updatedAt missing a zone', registry({ updatedAt: '2026-03-12T09:30:00' }));
  add('routes not an array', registry({ routes: {} }));
  add('holders not an array', registry({ holders: {} }));
  add('holders not an array and a route', registry({ holders: null, routes: [{ path: '/', holder: 'home' }] }));
  add('route not an object', withRoute('/x'));
  add('route unknown key', withRoute({ path: '/x', holder: 'home', title: 'X' }));
  add('route path without a slash', withRoute({ path: 'x', holder: 'home' }));
  add('route path empty', withRoute({ path: '', holder: 'home' }));
  add('route path with a combining mark after the slash', withRoute({ path: '/\u0301', holder: 'home' }));
  add('route path not a string', withRoute({ path: 1, holder: 'home' }));
  add('route path with an empty segment', withRoute({ path: '/a//b', holder: 'home' }));
  add('route path with a trailing slash', withRoute({ path: '/a/', holder: 'home' }));
  add('route path with a space', withRoute({ path: '/a b', holder: 'home' }));
  add('route path with a query', withRoute({ path: '/a?b=1', holder: 'home' }));
  add('route path * not last', withRoute({ path: '/*/a', holder: 'home' }));
  add('route path same param twice', withRoute({ path: '/a/:id/:id', holder: 'home' }));
  add('route param starting with a digit', withRoute({ path: '/a/:1d', holder: 'home' }));
  add('route path repeated', withRoute({ path: '/orders', holder: 'home' }));
  add('route path the same shape', withRoute({ path: '/orders/:ref', holder: 'home' }));
  add('route holder unknown', withRoute({ path: '/x', holder: 'cart' }));
  add('route holder not a slug', withRoute({ path: '/x', holder: 'Cart' }));
  add('holder not an object', withHolder('cart'));
  add('holder unknown key', withHolder({ holder: 'cart', module: 'cart', title: 'Cart' }));
  add('holder name not a slug', withHolder({ holder: 'Cart', module: 'cart' }));
  add('holder repeated', withHolder({ holder: 'home', module: 'cart' }));
  add('holder module missing', withHolder({ holder: 'cart' }));
  add('holder version not semver', withHolder({ holder: 'cart', module: 'cart', version: 'v1' }));
  add('holder props not an object', withHolder({ holder: 'cart', module: 'cart', props: [1] }));
  add('many errors in order', { format: 1, registry: 'X', updatedAt: 1, routes: [{ path: 'x', holder: 'y' }], holders: [{ holder: 'y' }] });
  return cases;
}

function registryRoutes() {
  const base = registry();
  const cases: { name: string; registry: RegistryRecord; path: string; expected: unknown }[] = [];
  const add = (name: string, path: string, r = base) => cases.push({ name, registry: r, path, expected: matchRoute(r, path) });
  add('root', '/');
  add('literal', '/orders');
  add('literal with a trailing slash', '/orders/');
  add('param', '/orders/42');
  add('param is the raw segment', '/orders/a%20b');
  add('query is ignored', '/orders/42?tab=items');
  add('fragment is ignored', '/orders#top');
  add('too many segments', '/orders/42/items');
  add('empty param segment', '/orders//');
  add('wildcard with one segment', '/help/billing');
  add('wildcard with many segments', '/help/billing/refunds');
  add('wildcard with nothing after it', '/help');
  add('no route', '/cart');
  add('case matters', '/Orders');
  add('no leading slash', 'orders');
  add('empty path', '');
  add('first match wins', '/orders/new', registry({ routes: [{ path: '/orders/:id', holder: 'order' }, { path: '/orders/new', holder: 'orders' }] }));
  add('literal listed first wins', '/orders/new', registry({ routes: [{ path: '/orders/new', holder: 'orders' }, { path: '/orders/:id', holder: 'order' }] }));
  add('two params', '/a/1/b/2', registry({ routes: [{ path: '/a/:x/b/:y', holder: 'home' }] }));
  add('root wildcard', '/any/thing', registry({ routes: [{ path: '/*', holder: 'home' }] }));
  add('no routes', '/', registry({ routes: [] }));
  add('Kelvin sign is not K', '/\u212Aiosk', registry({ routes: [{ path: '/Kiosk', holder: 'home' }] }));
  add('combining mark after a slash is a segment', '/orders/\u0301');
  add('combining mark after a trailing slash', '/orders/\u0301/');
  return cases;
}

function registryResolves() {
  const modules = [
    record({ module: 'billing' }),
    record({ module: 'home-feed', last: null, current: '1.2.0', next: null, rollout: 0 }),
    record({ module: 'help-pages', last: null, current: '1.1.0', next: null, rollout: 0 }),
  ];
  const cases: { name: string; registry: RegistryRecord; modules: unknown[]; userId: string | null; available: Record<string, string[]> | null; expected: unknown }[] = [];
  const add = (name: string, userId: string | null, available: Record<string, string[]> | null = null, mods: ModuleRecord[] = modules, r = registry()) =>
    cases.push({
      name,
      registry: r,
      modules: mods,
      userId,
      available,
      expected: resolveRegistry(r, mods, { ...(userId === null ? {} : { userId }), ...(available === null ? {} : { available }) }),
    });
  for (let i = 0; i < 6; i++) add(`downloaded modules, user-${i}`, `user-${i}`);
  add('no user', null);
  add('next reached for everyone', 'user-1', null, [record({ module: 'billing', rollout: 100 }), ...modules.slice(1)]);
  add('unhealthy falls back to last', 'user-1', null, [record({ module: 'billing', healthy: false }), ...modules.slice(1)]);
  add('no record for a module', 'user-1', null, modules.slice(0, 1));
  add('no records at all', 'user-1', null, []);
  add('every version in the app', 'user-1', { billing: ['2.3.1', '2.4.0', '2.5.0'], 'home-feed': ['1.2.0'], 'help-pages': ['1.0.0'] });
  add('next not in the app falls back to current', 'user-1', { billing: ['2.3.1', '2.4.0'], 'home-feed': ['1.2.0'], 'help-pages': ['1.0.0'] }, [record({ module: 'billing', rollout: 100 }), ...modules.slice(1)]);
  add('current not in the app falls back to last', null, { billing: ['2.3.1'], 'home-feed': ['1.2.0'], 'help-pages': ['1.0.0'] });
  add('unhealthy last not in the app never falls back to current', 'user-1', { billing: ['2.4.0'], 'home-feed': ['1.2.0'], 'help-pages': ['1.0.0'] }, [record({ module: 'billing', healthy: false }), ...modules.slice(1)]);
  add('unhealthy last in the app with current also there', 'user-1', { billing: ['2.3.1', '2.4.0'], 'home-feed': ['1.2.0'], 'help-pages': ['1.0.0'] }, [record({ module: 'billing', healthy: false }), ...modules.slice(1)]);
  add('nothing of the module in the app', 'user-1', { 'home-feed': ['1.2.0'] });
  add('pinned version not in the app', 'user-1', { billing: ['2.4.0'], 'home-feed': ['1.2.0'], 'help-pages': ['0.9.0'] });
  add('empty list for a module', 'user-1', { billing: [], 'home-feed': ['1.2.0'], 'help-pages': ['1.0.0'] });
  add('empty available object means nothing in the app', 'user-1', {});
  add('no holders', 'user-1', null, modules, registry({ holders: [], routes: [] }));
  add('rollout 100 with no user', null, null, [record({ module: 'billing', rollout: 100 }), ...modules.slice(1)]);
  add('rollout 100 with empty user id', '', null, [record({ module: 'billing', rollout: 100 }), ...modules.slice(1)]);
  add('rollout 50 with NFC accented id', '\u00e9', null, [record({ module: 'billing', rollout: 50 }), ...modules.slice(1)]);
  add('rollout 50 with NFD accented id', 'e\u0301', null, [record({ module: 'billing', rollout: 50 }), ...modules.slice(1)]);
  return cases;
}

function runtimeValidations() {
  const cases: { name: string; file: unknown; ok: boolean; errors: string[] }[] = [];
  const add = (name: string, file: unknown) => {
    const r = validateRuntimeFile(file);
    cases.push({ name, file, ok: r.ok, errors: r.errors.map(field) });
  };
  const without = (key: string) => {
    const f: Record<string, unknown> = { ...runtimeFile() };
    delete f[key];
    return f;
  };
  add('valid', runtimeFile());
  add('valid with $schema and a signature', runtimeFile({ $schema: 'x', signature: 'sig' }));
  add('valid with no signature key', without('signature'));
  add('valid with no modules', runtimeFile({}, []));
  add('not an object', [runtimeFile()]);
  add('null', null);
  add('unknown key', runtimeFile({ extra: 1 }));
  add('format 2', runtimeFile({ format: 2 }));
  add('format missing', without('format'));
  add('app empty', runtimeFile({ app: '' }));
  add('app too long', runtimeFile({ app: 'a'.repeat(201) }));
  add('app with 100 emoji fits in 200 UTF-16 code units', runtimeFile({ app: '😀'.repeat(100) }));
  add('app with 101 emoji is too long in UTF-16 code units', runtimeFile({ app: '😀'.repeat(101) }));
  add('revision negative', runtimeFile({ revision: -1 }));
  add('revision not whole', runtimeFile({ revision: 1.5 }));
  add('revision a string', runtimeFile({ revision: '1' }));
  add('updatedAt not a date', runtimeFile({ updatedAt: 'yesterday' }));
  add('signature a number', runtimeFile({ signature: 1 }));
  add('modules not an array', runtimeFile({ modules: {} }));
  add('module with history', runtimeFile({}, [{ ...runtimeModule(), history: [] } as never]));
  add('module with $schema', runtimeFile({}, [{ ...runtimeModule(), $schema: 'x' } as never]));
  add('module invalid', runtimeFile({}, [runtimeModule({ rollout: 101 })]));
  add('module not an object', runtimeFile({}, ['billing' as never]));
  add('module repeated', runtimeFile({}, [runtimeModule(), runtimeModule()]));
  return cases;
}

function runtimeBuilds() {
  const cases: { name: string; app: string; modules: unknown[]; expected: RuntimeFile }[] = [];
  const add = (name: string, modules: ModuleRecord[]) =>
    cases.push({ name, app: 'shop', modules, expected: buildRuntimeFile('shop', modules) });
  add('one module', [record()]);
  add('sorted by module and history dropped', [
    record({ module: 'search', updatedAt: '2026-03-14T00:00:00Z' }),
    record({ module: 'billing', history: [{ at: '2026-03-12T09:30:00Z', action: 'promote', from: '2.3.1', to: '2.4.0' }] }),
  ]);
  add('sorted by code point', [record({ module: 'b-mod' }), record({ module: 'a-mod' })]);
  add('no modules', []);
  add('pre-1970 UTC timestamp clamps revision to 0', [record({ updatedAt: '1970-01-01T00:00:00+01:00' })]);
  add('year 0000 timestamp clamps revision to 0', [record({ updatedAt: '0000-01-01T00:00:00Z' })]);
  return cases;
}

type ScriptedResponse = { status: 'changed'; file: unknown; etag: string | null } | { status: 'unchanged' } | { status: 'error' };

interface ScenarioStep {
  at: number;
  module: string;
  userId: string | null;
}

interface Scenario {
  name: string;
  saved: string | null;
  defaults: unknown;
  refreshMs: number;
  jitterMs: number;
  random: number;
  responses: ScriptedResponse[];
  steps: ScenarioStep[];
}

async function runScenario(s: Scenario) {
  let clock = 0;
  let calls = 0;
  const sent: (string | null)[] = [];
  const source = async (etag: string | null): Promise<RuntimeFetchResult> => {
    sent.push(etag);
    const r = s.responses[Math.min(calls++, s.responses.length - 1)]!;
    if (r.status === 'error') throw new Error('offline');
    return r;
  };
  let saved = s.saved;
  const rt = createRuntime({
    source,
    storage: { read: () => saved, write: (v) => void (saved = v) },
    defaults: s.defaults as RuntimeFile | null,
    refreshMs: s.refreshMs,
    jitterMs: s.jitterMs,
    random: () => s.random,
    now: () => clock,
  });
  const steps = [];
  for (const step of s.steps) {
    clock = step.at;
    const version = await rt.version(step.module, step.userId === null ? {} : { userId: step.userId });
    await rt.refresh();
    const st = rt.state();
    steps.push({
      ...step,
      expected: {
        version,
        origin: st.origin,
        revision: st.revision,
        etag: st.etag,
        fetches: st.fetches,
        nextRefreshAt: st.nextRefreshAt,
        sent: [...sent],
        savedEtag: saved === null ? null : (JSON.parse(saved).etag as string | null),
      },
    });
  }
  return { ...s, steps };
}

async function runtimeScenarios() {
  const a = runtimeFile({ revision: 1000 }, [runtimeModule({ current: '2.4.0', next: null, rollout: 0 })]);
  const b = runtimeFile({ revision: 2000 }, [runtimeModule({ last: '2.4.0', current: '2.5.0', next: null, rollout: 0 })]);
  const d = runtimeFile({ revision: 1 }, [runtimeModule({ last: null, current: '2.0.0', next: null, rollout: 0 })]);
  const r100 = runtimeFile({ revision: 1000 }, [runtimeModule({ current: '2.4.0', next: '2.5.0', rollout: 100 })]);
  const changed = (file: unknown, etag: string | null): ScriptedResponse => ({ status: 'changed', file, etag });
  const unchanged: ScriptedResponse = { status: 'unchanged' };
  const error: ScriptedResponse = { status: 'error' };
  const step = (at: number, module = 'billing', userId: string | null = 'user-1'): ScenarioStep => ({ at, module, userId });
  const base = { saved: null, defaults: null, refreshMs: 1000, jitterMs: 0, random: 0 };
  const savedCopy = (file: RuntimeFile, etag: string | null) => JSON.stringify({ etag, body: file });
  const scenarios: Scenario[] = [
    { ...base, name: 'first install waits for the network', responses: [changed(a, '"a"')], steps: [step(0), step(10)] },
    {
      ...base,
      name: 'bundled defaults when offline with no saved copy',
      defaults: d,
      responses: [error],
      steps: [step(0), step(1000)],
    },
    { ...base, name: 'nothing at all gives null', responses: [error], steps: [step(0)] },
    {
      ...base,
      name: 'saved copy first, then the network in the background',
      saved: savedCopy(a, '"a"'),
      responses: [changed(b, '"b"')],
      steps: [step(0), step(10)],
    },
    {
      ...base,
      name: 'saved copy wins over defaults when offline',
      saved: savedCopy(a, '"a"'),
      defaults: d,
      responses: [error],
      steps: [step(0)],
    },
    {
      ...base,
      name: 'broken saved copy is ignored',
      saved: '{not json',
      defaults: d,
      responses: [changed(a, '"a"')],
      steps: [step(0)],
    },
    {
      ...base,
      name: 'saved copy that fails validation is ignored',
      saved: JSON.stringify({ etag: '"x"', body: { format: 2 } }),
      responses: [error],
      steps: [step(0)],
    },
    {
      ...base,
      name: '304 keeps the copy in memory and sends the ETag',
      responses: [changed(a, '"a"'), unchanged, changed(b, '"b"')],
      steps: [step(0), step(500), step(1000), step(1500), step(2000), step(2001)],
    },
    {
      ...base,
      name: 'an invalid file from the network is ignored',
      responses: [changed(a, '"a"'), changed({ format: 1 }, '"bad"')],
      steps: [step(0), step(1000), step(1001)],
    },
    {
      ...base,
      name: 'an error after a good fetch keeps the copy',
      responses: [changed(a, '"a"'), error, changed(b, '"b"')],
      steps: [step(0), step(1000), step(2000), step(2001)],
    },
    {
      ...base,
      name: 'jitter delays the next fetch',
      refreshMs: 1000,
      jitterMs: 500,
      random: 0.5,
      responses: [changed(a, '"a"'), unchanged],
      steps: [step(0), step(1249), step(1250)],
    },
    {
      ...base,
      name: 'unknown module gives null',
      responses: [changed(a, '"a"')],
      steps: [step(0, 'search'), step(1, 'billing', null)],
    },
    {
      ...base,
      name: 'defaults are replaced once the network answers',
      defaults: d,
      responses: [error, changed(a, '"a"')],
      steps: [step(0), step(1000), step(1001)],
    },
    {
      ...base,
      name: 'an older file from the network is ignored',
      responses: [changed(b, '"b"'), changed(a, '"a"')],
      steps: [step(0), step(1000), step(1001)],
    },
    {
      ...base,
      name: 'the network replaces a newer saved copy',
      saved: savedCopy(b, '"b"'),
      responses: [changed(a, '"a"')],
      steps: [step(0), step(1)],
    },
    {
      ...base,
      name: 'rollout 100 skips empty and missing user ids and hashes unicode ids',
      responses: [changed(r100, '"r"')],
      steps: [step(0, 'billing', ''), step(1, 'billing', null), step(2, 'billing', '日本語')],
    },
  ];
  const out = [];
  for (const s of scenarios) out.push(await runScenario(s));
  return out;
}

function releasePlans() {
  const rec = (module: string, o: Record<string, unknown> = {}) => record({ module, last: '1.0.0', current: '1.1.0', next: null, rollout: 0, ...o });
  const records = [rec('billing', { last: '2.3.1', current: '2.4.0' }), rec('sign-in'), rec('help-pages', { last: null, current: '1.0.0' })];
  const base = { release: '4.2.0', platform: 'ios', modules: [{ module: 'billing', version: '2.5.0' }], records };
  const cases: Record<string, unknown>[] = [];
  const add = (name: string, o: Record<string, unknown> = {}, by?: string) => {
    const input = { ...base, ...o };
    const c: Record<string, unknown> = { name, input, now: NOW };
    if (by !== undefined) c.by = by;
    try {
      c.expected = planRelease(input as never, { now: NOW, ...(by === undefined ? {} : { by }) });
    } catch (err) {
      if (!(err instanceof VersimoError)) throw err;
      c.error = err.code;
    }
    cases.push(c);
  };
  add('one changed module on iOS', {}, 'alex');
  add('one changed module on Android', { platform: 'android' });
  add('changed and unchanged modules', { modules: [{ module: 'billing', version: '2.5.0' }, { module: 'sign-in', version: '1.1.0' }] });
  add('unhealthy unchanged module with a last the app does not ship', {
    modules: [{ module: 'sign-in', version: '1.1.0' }],
    records: [rec('sign-in', { healthy: false })],
  });
  add('unhealthy changed module during the switch', {
    records: [rec('billing', { last: '2.3.1', current: '2.4.0', healthy: false })],
  });
  add('unhealthy unchanged module with a drafted next the app does not ship', {
    modules: [{ module: 'sign-in', version: '1.1.0' }],
    records: [rec('sign-in', { healthy: false, next: '1.2.0', rollout: 30 })],
  });
  add('unchanged module with no last drops nothing', { modules: [{ module: 'help-pages', version: '1.0.0' }] });
  add('changed module with no last keeps current', { modules: [{ module: 'help-pages', version: '1.1.0' }] });
  add('a module the release does not name is left alone', { modules: [{ module: 'sign-in', version: '1.1.0' }] });
  add('own store steps and switch', { storeSteps: [10, 100], switchAfter: 50, switchSteps: [100] });
  add('drafted next is replaced', { records: [rec('billing', { last: '2.3.1', current: '2.4.0', next: '2.4.5', rollout: 30 })] });
  add('unchanged module with a drafted next the app does not ship', {
    modules: [{ module: 'sign-in', version: '1.1.0' }],
    records: [rec('sign-in', { next: '1.2.0', rollout: 30 })],
  });
  add('prerelease above current', { modules: [{ module: 'billing', version: '2.5.0-beta.1' }] });
  add('release empty', { release: '' });
  add('platform web', { platform: 'web' });
  add('no modules', { modules: [] });
  add('module without a record', { modules: [{ module: 'nope', version: '1.0.0' }] });
  add('module named twice', { modules: [{ module: 'billing', version: '2.5.0' }, { module: 'billing', version: '2.6.0' }] });
  add('records not a list', { records: {} });
  add('module entry null', { modules: [null] });
  add('module entry without a version', { modules: [{ module: 'billing' }] });
  add('record null', { records: [null] });
  add('record current not semver', { records: [rec('billing', { current: 'v2' })] });
  add('module with two records', { records: [rec('billing', { last: '2.3.1', current: '2.4.0' }), rec('billing', { last: '2.3.1', current: '2.4.1' })] });
  add('version not semver', { modules: [{ module: 'billing', version: 'v2' }] });
  add('version below current', { modules: [{ module: 'billing', version: '2.3.0' }] });
  add('store steps empty', { storeSteps: [] });
  add('store steps not ending at 100', { storeSteps: [10, 50] });
  add('store steps not rising', { storeSteps: [50, 20, 100] });
  add('switch steps with 0', { switchSteps: [0, 100] });
  add('switch steps not ending at 100', { switchSteps: [50] });
  add('switchAfter 101', { switchAfter: 101 });
  const nullInput: Record<string, unknown> = { name: 'release input null', input: null, now: NOW };
  try {
    planRelease(null as never, { now: NOW });
  } catch (err) {
    if (!(err instanceof VersimoError)) throw err;
    nullInput.error = err.code;
  }
  cases.push(nullInput);
  return cases;
}

export async function buildVectors() {
  return {
    description:
      'Language-neutral test vectors for every Versimo port. Generated from Versimo for TypeScript by spec/generate.ts. Do not edit by hand.',
    format: 1,
    notes: {
      transitions:
        'Each case gives the input record, an op, its args, an optional by, and a fixed now. expected is the output record, or error is the error code.',
      resolve: 'userId null means no user id. An empty string also means no user.',
      posthog:
        'flag is one entry of a PostHog /flags?v=2 answer, or null when the flag is absent. rollout is the share on next it gives, or null to keep the record rollout.',
      validation: 'errors lists the field named at the start of each error message, in order.',
      health:
        'Each case gives the record, checks, observation, a fixed now and an optional by. expected has the record after the check, the verdict and rolledBack, or error is the error code. A missing key in checks or observation means it is not set.',
      runtimeValidation: 'file is a candidate runtime file. errors lists the field named at the start of each error message, in order.',
      registryValidation: 'registry is a candidate registry record. errors lists the field named at the start of each error message, in order.',
      registryRoute: 'expected is the holder and params of the first route matching path, or null. A query, a fragment and one trailing slash are ignored. * matches the rest of the path, which may be empty. Params are raw segments, not decoded.',
      registryResolve:
        'modules are the module records. userId null means no user. available null means modules download, otherwise it lists the versions of each module inside the app. expected has one entry per holder in registry order.',
      releasePlan:
        'input is a native release: the store build with the version of each module in it, and the module records. expected is the dry run, or error is the error code. A changed module goes through draft, the switch steps and promote with the fixed now and optional by, so its old current becomes last and ships in the app. An unchanged module ships no last copy, but its record keeps its last. rollback is where a rollback sends users after the switch and whether the app ships it. warnings are codes in a fixed order: LAST_NOT_IN_APP_ALREADY, LAST_NOT_IN_APP, LAST_NOT_IN_APP_DURING_SWITCH, NEXT_NOT_IN_APP. An unhealthy module with a last the app does not ship is already in force (LAST_NOT_IN_APP_ALREADY). store steps count from 1.',
      runtimeBuild: 'modules go in, expected is the runtime file built for app. revision is the newest updatedAt in epoch milliseconds.',
      runtime:
        'Run each scenario with a fake clock starting at 0. saved is the stored copy, a JSON string of { etag, body }, or null. responses answer fetches in order and the last repeats: changed gives a file and ETag, unchanged is a 304, error is a failed request. The next fetch is due at now + refreshMs + floor(random * (jitterMs + 1)). Start reads the saved copy, serves it at once and fetches in the background, or with no copy waits for the fetch and falls back to defaults. For each step, set the clock to at, evaluate the version of module for userId, then let any background fetch finish and compare the state. sent lists the If-None-Match value of every fetch so far, savedEtag is the etag in storage.',
    },
    bucket: buckets(),
    resolve: resolves(),
    transitions: transitions(),
    validation: validations(),
    semver: semvers(),
    posthog: posthogFlags(),
    health: healths(),
    runtimeValidation: runtimeValidations(),
    runtimeBuild: runtimeBuilds(),
    registryValidation: registryValidations(),
    registryRoute: registryRoutes(),
    registryResolve: registryResolves(),
    releasePlan: releasePlans(),
    runtime: await runtimeScenarios(),
  };
}
