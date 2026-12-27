import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateRecord } from '../src/index.js';
import { makeRecord } from './helpers.js';

const errorsOf = (v: unknown) => validateRecord(v).errors;

test('a good record passes', () => {
  assert.deepEqual(validateRecord(makeRecord()), { ok: true, errors: [] });
});

test('the shipped example passes', () => {
  const example = JSON.parse(readFileSync(new URL('../schema/examples/billing.json', import.meta.url), 'utf8'));
  assert.deepEqual(validateRecord(example), { ok: true, errors: [] });
});

test('non-objects fail', () => {
  for (const v of [null, undefined, 'x', 1, [], true]) assert.equal(validateRecord(v).ok, false);
});

test('each bad field is reported by name', () => {
  assert.match(errorsOf(makeRecord({ module: 'Billing' })).join(), /module/);
  assert.match(errorsOf(makeRecord({ module: '' })).join(), /module/);
  assert.match(errorsOf(makeRecord({ last: '2.3' })).join(), /last/);
  assert.match(errorsOf(makeRecord({ current: 'x' })).join(), /current/);
  assert.match(errorsOf(makeRecord({ next: 5 as unknown as string })).join(), /next/);
  assert.match(errorsOf(makeRecord({ rollout: 101 })).join(), /rollout/);
  assert.match(errorsOf(makeRecord({ rollout: 2.5 })).join(), /rollout/);
  assert.match(errorsOf(makeRecord({ healthy: 'yes' as unknown as boolean })).join(), /healthy/);
  assert.match(errorsOf(makeRecord({ updatedAt: '2026-03-12' })).join(), /updatedAt/);
  assert.match(errorsOf(makeRecord({ updatedAt: '2026-13-45T00:00:00Z' })).join(), /updatedAt/);
});

test('missing fields fail', () => {
  const { current: _c, ...rest } = makeRecord();
  assert.match(errorsOf(rest).join(), /current/);
});

test('unknown keys fail', () => {
  assert.match(errorsOf({ ...makeRecord(), extra: 1 }).join(), /extra is not allowed/);
});

test('history entries are checked', () => {
  const bad = makeRecord({
    history: [
      { at: 'yesterday', action: 'explode' as never, from: 1 as never, to: null, by: 7 as never },
      'nope' as never,
    ],
  });
  const text = errorsOf(bad).join('\n');
  assert.match(text, /history\[0\]\.at/);
  assert.match(text, /history\[0\]\.action/);
  assert.match(text, /history\[0\]\.from/);
  assert.match(text, /history\[0\]\.by/);
  assert.match(text, /history\[1\] must be an object/);
  assert.match(errorsOf({ ...makeRecord(), history: {} }).join(), /history must be an array/);
});

test('ordering rules are checked', () => {
  assert.match(errorsOf(makeRecord({ next: '2.4.0' })).join(), /next must be greater/);
  assert.match(errorsOf(makeRecord({ last: '2.4.0' })).join(), /last must be lower/);
  assert.match(errorsOf(makeRecord({ next: null, rollout: 10 })).join(), /rollout must be 0/);
});

test('rejects negative or non-finite rollouts, invalid $schema and build-metadata ties', () => {
  for (const rollout of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.match(errorsOf(makeRecord({ rollout })).join(), /rollout/, String(rollout));
  }
  assert.match(errorsOf({ ...makeRecord(), $schema: 123 }).join(), /\$schema/);
  assert.match(errorsOf(makeRecord({ next: '2.4.0+build.1' })).join(), /next must be greater/);
  assert.match(errorsOf(makeRecord({ last: '2.4.0+build.1' })).join(), /last must be lower/);
  assert.deepEqual(errorsOf(makeRecord({ rollout: -1, next: '2.4.0' })), ['rollout must be an integer from 0 to 100']);
});

test('rejects malformed slugs and malformed history entries', () => {
  for (const slug of ['-billing', 'billing-', 'a--b', 'sign_in', 'billing\n']) {
    assert.match(errorsOf(makeRecord({ module: slug })).join(), /module/, JSON.stringify(slug));
  }
  const bad = makeRecord({
    history: [
      { at: '2026-03-12T09:30:00Z', action: 'rollback', from: '2.4.0', to: 9 as never, reason: 42 as never, extra: true } as never,
      null as never,
      [] as never,
    ],
  });
  const text = errorsOf(bad).join('\n');
  assert.match(text, /history\[0\]\.extra is not allowed/);
  assert.match(text, /history\[0\]\.to must be a string or null/);
  assert.match(text, /history\[0\]\.reason must be a string/);
  assert.match(text, /history\[1\] must be an object/);
  assert.match(text, /history\[2\] must be an object/);
});

test('24:00:00 rejects positive fractional seconds', () => {
  assert.equal(validateRecord(makeRecord({ updatedAt: '2026-03-12T24:00:00.0Z' })).ok, true);
  assert.equal(validateRecord(makeRecord({ updatedAt: '2026-03-12T24:00:00.000Z' })).ok, true);
  assert.equal(validateRecord(makeRecord({ updatedAt: '2026-03-12T24:00:00.0000Z' })).ok, true);
  assert.equal(validateRecord(makeRecord({ updatedAt: '2026-03-12T24:00:00.0001Z' })).ok, false);
  assert.equal(validateRecord(makeRecord({ updatedAt: '2026-03-12T24:00:00.001Z' })).ok, false);
  assert.equal(validateRecord(makeRecord({ updatedAt: '2026-03-12T24:00:00.5Z' })).ok, false);
});
