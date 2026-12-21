import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planRelease, resolveRegistry, rollback, SWITCH_STEPS, VersimoError, type ModuleRecord, type RegistryRecord } from '../src/index.js';

const NOW = '2026-04-01T10:00:00.000Z';

const rec = (module: string, o: Partial<ModuleRecord> = {}): ModuleRecord => ({
  module,
  last: '1.0.0',
  current: '1.1.0',
  next: null,
  rollout: 0,
  healthy: true,
  updatedAt: '2026-03-12T09:30:00Z',
  ...o,
});

const records = [rec('billing', { last: '2.3.1', current: '2.4.0' }), rec('sign-in'), rec('help-pages', { last: null, current: '1.0.0' })];

test('a dry run shows the store steps, the switch and which modules keep a last copy', () => {
  const plan = planRelease(
    { release: '4.2.0', platform: 'ios', modules: [{ module: 'billing', version: '2.5.0' }, { module: 'sign-in', version: '1.1.0' }], records },
    { now: NOW, by: 'alex' },
  );
  assert.equal(plan.overTheAir, false);
  assert.deepEqual(plan.store.steps.map((s) => [s.step, s.percent]), [[1, 1], [2, 2], [3, 5], [4, 10], [5, 20], [6, 50], [7, 100]]);
  assert.deepEqual(plan.switchOn.after, { store: 100 });
  assert.deepEqual(plan.switchOn.steps, [10, 50, 100]);
  const [billing, signIn] = plan.modules;
  assert.deepEqual(billing, {
    module: 'billing',
    from: '2.4.0',
    to: '2.5.0',
    changed: true,
    ship: ['2.5.0', '2.4.0'],
    keepLast: '2.4.0',
    dropLast: null,
    after: { last: '2.4.0', current: '2.5.0', next: null, rollout: 0 },
    rollback: { to: '2.4.0', inApp: true },
    warnings: ['LAST_NOT_IN_APP_DURING_SWITCH'],
  });
  assert.deepEqual(signIn, {
    module: 'sign-in',
    from: '1.1.0',
    to: '1.1.0',
    changed: false,
    ship: ['1.1.0'],
    keepLast: null,
    dropLast: '1.0.0',
    after: { last: '1.0.0', current: '1.1.0', next: null, rollout: 0 },
    rollback: { to: '1.0.0', inApp: false },
    warnings: ['LAST_NOT_IN_APP'],
  });
});

test('the dry run changes only the changed modules, through the normal transitions', () => {
  const plan = planRelease({ release: '4.2.0', platform: 'android', modules: [{ module: 'billing', version: '2.5.0' }], records }, { now: NOW, by: 'alex' });
  assert.deepEqual(plan.store.steps.map((s) => s.percent), [1, 5, 20, 50, 100]);
  const billing = plan.records.find((r) => r.module === 'billing')!;
  assert.equal(billing.current, '2.5.0');
  assert.equal(billing.last, '2.4.0');
  assert.deepEqual(billing.history!.map((h) => h.action), ['draft', 'rollout', 'rollout', 'rollout', 'promote']);
  assert.equal(billing.history![0]!.by, 'alex');
  assert.deepEqual(plan.records.find((r) => r.module === 'sign-in'), records[1]);
  assert.equal(records[0]!.current, '2.4.0', 'the input records are not changed');
});

test('a module the release does not name is left alone', () => {
  const plan = planRelease({ release: '4.2.0', platform: 'ios', modules: [{ module: 'billing', version: '2.4.0' }], records }, { now: NOW });
  assert.equal(plan.modules.length, 1);
  assert.equal(plan.modules[0]!.changed, false);
  assert.deepEqual(plan.records, records);
});

test('steps can be set and the switch can wait for part of the store release', () => {
  const plan = planRelease(
    { release: '4.2.0', platform: 'ios', modules: [{ module: 'billing', version: '2.5.0' }], records, storeSteps: [10, 100], switchAfter: 50, switchSteps: [100] },
    { now: NOW },
  );
  assert.deepEqual(plan.store.steps.map((s) => s.percent), [10, 100]);
  assert.deepEqual(plan.switchOn, { after: { store: 50 }, steps: [100] });
});

test('an unchanged module keeps its last in the record, and the plan says a rollback to it leaves the holder empty', () => {
  const plan = planRelease({ release: '4.2.0', platform: 'ios', modules: [{ module: 'sign-in', version: '1.1.0' }], records }, { now: NOW });
  const [signIn] = plan.modules;
  assert.deepEqual(signIn!.ship, ['1.1.0']);
  assert.equal(signIn!.dropLast, '1.0.0');
  assert.deepEqual(signIn!.rollback, { to: '1.0.0', inApp: false });
  assert.deepEqual(signIn!.warnings, ['LAST_NOT_IN_APP']);
  // What the warning means: the record still offers the rollback, and the new build does not ship its target.
  const record = plan.records.find((r) => r.module === 'sign-in')!;
  assert.equal(record.last, '1.0.0');
  const rolledBack = rollback(record, { now: NOW });
  const registry: RegistryRecord = {
    format: 1,
    registry: 'shop-app',
    updatedAt: NOW,
    routes: [{ path: '/sign-in', holder: 'sign-in' }],
    holders: [{ holder: 'sign-in', module: 'sign-in' }],
  };
  const ctx = { userId: 'u1', available: { 'sign-in': signIn!.ship } };
  assert.equal(resolveRegistry(registry, [record], ctx)[0]!.version, '1.1.0');
  const [empty] = resolveRegistry(registry, [rolledBack], ctx);
  assert.deepEqual([empty!.version, empty!.reason], [null, 'NOT_IN_APP']);
});

test('a changed module ships its rollback target, and the plan names the switch window when its old last leaves', () => {
  const plan = planRelease(
    {
      release: '4.2.0',
      platform: 'ios',
      modules: [{ module: 'billing', version: '2.5.0' }, { module: 'help-pages', version: '1.1.0' }],
      records,
    },
    { now: NOW },
  );
  const [billing, help] = plan.modules;
  assert.deepEqual(billing!.rollback, { to: '2.4.0', inApp: true });
  assert.ok(billing!.ship.includes(billing!.rollback!.to));
  assert.deepEqual(billing!.warnings, ['LAST_NOT_IN_APP_DURING_SWITCH']);
  assert.deepEqual(help!.rollback, { to: '1.0.0', inApp: true });
  assert.deepEqual(help!.warnings, [], 'no old last, so nothing leaves the app during the switch');
});

test('an unchanged module with no last offers no rollback, and a drafted next it does not ship is named', () => {
  const own = [rec('help-pages', { last: null, current: '1.0.0', next: '1.2.0', rollout: 30 }), rec('sign-in', { next: '1.2.0', rollout: 30 })];
  const plan = planRelease(
    { release: '4.2.0', platform: 'ios', modules: [{ module: 'help-pages', version: '1.0.0' }, { module: 'sign-in', version: '1.1.0' }], records: own },
    { now: NOW },
  );
  const [help, signIn] = plan.modules;
  assert.equal(help!.rollback, null);
  assert.deepEqual(help!.warnings, ['NEXT_NOT_IN_APP']);
  assert.deepEqual(help!.ship, ['1.0.0']);
  assert.deepEqual(signIn!.warnings, ['LAST_NOT_IN_APP', 'NEXT_NOT_IN_APP']);
});

test('the plan owns its step lists: editing them changes no default and no input', () => {
  const switchSteps = [20, 100];
  const a = planRelease({ release: '4.2.0', platform: 'ios', modules: [{ module: 'billing', version: '2.5.0' }], records }, { now: NOW });
  a.switchOn.steps.push(999);
  assert.deepEqual(SWITCH_STEPS, [10, 50, 100]);
  assert.ok(Object.isFrozen(SWITCH_STEPS));
  const b = planRelease({ release: '4.2.0', platform: 'ios', modules: [{ module: 'billing', version: '2.5.0' }], records }, { now: NOW });
  assert.deepEqual(b.switchOn.steps, [10, 50, 100]);
  const c = planRelease({ release: '4.2.0', platform: 'ios', modules: [{ module: 'billing', version: '2.5.0' }], records, switchSteps }, { now: NOW });
  c.switchOn.steps.push(999);
  assert.deepEqual(switchSteps, [20, 100]);
});

const refused = (input: Parameters<typeof planRelease>[0], code: string, message?: RegExp) =>
  assert.throws(() => planRelease(input, { now: NOW }), (e) => e instanceof VersimoError && e.code === code && (message?.test(e.message) ?? true));
const base = { release: '4.2.0', platform: 'ios' as const, modules: [{ module: 'billing', version: '2.5.0' }], records };

test('bad input is refused', () => {
  refused({ ...base, release: '' }, 'INVALID_INPUT', /release/);
  refused({ ...base, platform: 'web' as never }, 'INVALID_INPUT', /platform/);
  refused({ ...base, modules: [] }, 'INVALID_INPUT', /modules/);
  refused({ ...base, modules: [{ module: 'nope', version: '1.0.0' }] }, 'NOT_FOUND', /nope/);
  refused({ ...base, modules: [{ module: 'billing', version: '2.5.0' }, { module: 'billing', version: '2.6.0' }] }, 'INVALID_INPUT', /twice/);
  refused({ ...base, modules: [{ module: 'billing', version: 'v2' }] }, 'INVALID_INPUT', /semver/);
  refused({ ...base, modules: [{ module: 'billing', version: '2.3.0' }] }, 'INVALID_INPUT', /greater/);
  refused({ ...base, storeSteps: [] }, 'INVALID_INPUT', /storeSteps/);
  refused({ ...base, storeSteps: [10, 50] }, 'INVALID_INPUT', /100/);
  refused({ ...base, storeSteps: [50, 20, 100] }, 'INVALID_INPUT', /storeSteps/);
  refused({ ...base, switchSteps: [0, 100] }, 'INVALID_INPUT', /switchSteps/);
  refused({ ...base, switchSteps: [50] }, 'INVALID_INPUT', /100/);
  refused({ ...base, switchAfter: 101 }, 'INVALID_INPUT', /switchAfter/);
});

test('malformed modules and records are refused with a Versimo error, never a raw TypeError', () => {
  refused({ ...base, records: undefined as never }, 'INVALID_INPUT', /records/);
  refused({ ...base, records: {} as never }, 'INVALID_INPUT', /records/);
  refused({ ...base, modules: [null as never] }, 'INVALID_INPUT', /modules\[0\]/);
  refused({ ...base, modules: [{ module: 'billing' } as never] }, 'INVALID_INPUT', /modules\[0\]/);
  refused({ ...base, records: [null as never] }, 'INVALID_RECORD', /records\[0\]/);
  refused({ ...base, records: [rec('billing', { current: 'v2' })] }, 'INVALID_RECORD', /records\[0\]: current/);
  refused({ ...base, records: [rec('billing', { last: '9.0.0' })] }, 'INVALID_RECORD', /last must be lower/);
  refused({ ...base, records: [rec('billing', { current: '2.4.0' }), rec('billing', { current: '2.4.1' })] }, 'INVALID_INPUT', /billing twice/);
});

test('an empty release input is refused with a Versimo error, never a raw TypeError', () => {
  refused(null as never, 'INVALID_INPUT', /release/);
  refused(undefined as never, 'INVALID_INPUT', /release/);
  refused([] as never, 'INVALID_INPUT', /release/);
});

test('an unchanged module that is already unhealthy warns that the empty holder is in force from day one', () => {
  const own = [rec('sign-in', { healthy: false })];
  const plan = planRelease({ release: '4.2.0', platform: 'ios', modules: [{ module: 'sign-in', version: '1.1.0' }], records: own }, { now: NOW });
  const [signIn] = plan.modules;
  assert.deepEqual(signIn!.warnings, ['LAST_NOT_IN_APP_ALREADY']);
  const registry: RegistryRecord = {
    format: 1,
    registry: 'shop-app',
    updatedAt: NOW,
    routes: [{ path: '/sign-in', holder: 'sign-in' }],
    holders: [{ holder: 'sign-in', module: 'sign-in' }],
  };
  const ctx = { userId: 'u1', available: { 'sign-in': signIn!.ship } };
  const [resolved] = resolveRegistry(registry, plan.records, ctx);
  assert.deepEqual([resolved!.version, resolved!.reason], [null, 'NOT_IN_APP']);
});

test('a changed module that is already unhealthy during the switch warns that the empty holder is in force from day one', () => {
  const own = [rec('billing', { last: '2.3.1', current: '2.4.0', healthy: false })];
  const plan = planRelease({ release: '4.2.0', platform: 'ios', modules: [{ module: 'billing', version: '2.5.0' }], records: own }, { now: NOW });
  assert.deepEqual(plan.modules[0]!.warnings, ['LAST_NOT_IN_APP_ALREADY']);
});

test('fields a record may carry from the API are ignored', () => {
  const plan = planRelease({ ...base, records: [{ ...rec('billing', { last: '2.3.1', current: '2.4.0' }), app: 'shop' } as never] }, { now: NOW });
  assert.equal(plan.modules[0]!.to, '2.5.0');
});
