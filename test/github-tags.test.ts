import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modulesFromTags, parseModuleTag, recordFromTags } from '../src/github/index.js';
import { validateRecord, VersimoError } from '../src/index.js';

test('parseModuleTag reads module/vX.Y.Z', () => {
  assert.deepEqual(parseModuleTag('billing/v2.4.0'), { module: 'billing', version: '2.4.0' });
  assert.deepEqual(parseModuleTag('refs/tags/sign-in/v1.0.0-rc.1'), { module: 'sign-in', version: '1.0.0-rc.1' });
});

test('parseModuleTag ignores everything else', () => {
  for (const tag of ['v1.0.0', 'billing/1.0.0', 'Billing/v1.0.0', 'packages/go/v0.2.0', 'billing/v1.0', '/v1.0.0', 'billing/vx']) {
    assert.equal(parseModuleTag(tag), null, tag);
  }
});

test('modulesFromTags groups, sorts newest first and drops duplicates', () => {
  const tags = ['billing/v2.3.1', 'v0.2.0', 'billing/v2.10.0', 'search/v1.0.0', 'billing/v2.4.0', 'billing/v2.4.0', 'billing/v2.5.0-rc.1'];
  assert.deepEqual(modulesFromTags(tags), {
    billing: ['2.10.0', '2.5.0-rc.1', '2.4.0', '2.3.1'],
    search: ['1.0.0'],
  });
});

test('recordFromTags takes the two newest stable versions', () => {
  const record = recordFromTags('billing', ['2.5.0-rc.1', '2.3.1', '2.4.0', '2.0.0+build-1'], '2026-11-25T23:00:00Z');
  assert.deepEqual(record, {
    module: 'billing',
    last: '2.3.1',
    current: '2.4.0',
    next: null,
    rollout: 0,
    healthy: true,
    updatedAt: '2026-11-25T23:00:00.000Z',
  });
  assert.equal(validateRecord(record).ok, true);
});

test('recordFromTags with one version has no last', () => {
  assert.equal(recordFromTags('search', ['1.0.0'])?.last, null);
});

test('recordFromTags gives null with no stable version', () => {
  assert.equal(recordFromTags('search', ['1.0.0-beta.1']), null);
  assert.equal(recordFromTags('search', []), null);
});

test('parseModuleTag rejects malformed slugs, double prefixes and trailing characters', () => {
  for (const tag of [
    '',
    'refs/tags/',
    'refs/tags/refs/tags/billing/v1.0.0',
    '-billing/v1.0.0',
    'billing-/v1.0.0',
    'a--b/v1.0.0',
    'sign_in/v1.0.0',
    'billing/V1.0.0',
    'billing/vv1.0.0',
    'billing/v',
    'billing/v1.0.0\n',
    'billing/v1.0.0/extra',
  ]) {
    assert.equal(parseModuleTag(tag), null, JSON.stringify(tag));
  }
});

test('modulesFromTags handles empty input and refs/tags duplicates, and recordFromTags collapses build metadata', () => {
  assert.deepEqual(modulesFromTags([]), {});
  assert.deepEqual(modulesFromTags(['v1.0.0', 'bad']), {});
  const grouped = modulesFromTags(['z-mod/v1.0.0', 'a-mod/v1.0.0', 'refs/tags/a-mod/v1.0.0']);
  assert.deepEqual(Object.keys(grouped), ['a-mod', 'z-mod']);
  assert.deepEqual(grouped['a-mod'], ['1.0.0']);

  const rec = recordFromTags('billing', ['not-semver', 'v2.0.0', '2.0.0+a', '2.0.0+b', '1.9.0'], '2026-04-01T00:00:00Z');
  assert.equal(rec?.current, '2.0.0+a');
  assert.equal(rec?.last, '1.9.0');
  assert.equal(validateRecord(rec).ok, true);
  assert.equal(recordFromTags('billing', ['1.0.0', '1.0.0+dup'], '2026-04-01T00:00:00Z')?.last, null);
});

test('modulesFromTags handles prototype property names such as constructor', () => {
  const grouped = modulesFromTags(['constructor/v1.0.0', 'constructor/v1.2.0', 'billing/v2.0.0']);
  assert.equal(Object.getPrototypeOf(grouped), Object.prototype);
  assert.deepEqual(grouped, {
    billing: ['2.0.0'],
    constructor: ['1.2.0', '1.0.0'],
  });
});

test('recordFromTags refuses invalid module names and invalid now values', () => {
  for (const badModule of ['', 'Billing', 'sign_in', '-billing', 'a--b', 'billing/extra']) {
    assert.throws(
      () => recordFromTags(badModule, ['1.0.0'], '2026-04-01T00:00:00Z'),
      (err: unknown) => err instanceof VersimoError && err.code === 'INVALID_INPUT',
      JSON.stringify(badModule),
    );
  }
  assert.throws(
    () => recordFromTags('Bad', [], '2026-04-01T00:00:00Z'),
    (err: unknown) => err instanceof VersimoError && err.code === 'INVALID_INPUT',
  );
  for (const badNow of ['not a date', '', Number.NaN, Number.POSITIVE_INFINITY, new Date('invalid'), '+010000-01-01T00:00:00Z', new Date(-1e14)]) {
    assert.throws(
      () => recordFromTags('billing', ['1.0.0'], badNow),
      (err: unknown) => err instanceof VersimoError && err.code === 'INVALID_INPUT',
      String(badNow),
    );
  }
});
