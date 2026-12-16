import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planRelease, VersimoError, type ModuleRecord } from '../src/index.js';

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
  assert.deepEqual(plan.store.steps.map((s) => [s.day, s.percent]), [[1, 1], [2, 2], [3, 5], [4, 10], [5, 20], [6, 50], [7, 100]]);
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
