import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { affectedModules, allModules, matchesPattern, validateAffectedMap, type AffectedMap } from '../src/index.js';

const repoMap = JSON.parse(readFileSync(new URL('../versimo.ci.json', import.meta.url), 'utf8')) as AffectedMap;
const on = (map: AffectedMap, files: string[]) =>
  Object.entries(affectedModules(map, files).modules)
    .filter(([, v]) => v)
    .map(([k]) => k);

test('patterns: folder prefix, file ending and exact path', () => {
  assert.equal(matchesPattern('src/a.ts', 'src/'), true);
  assert.equal(matchesPattern('srcx/a.ts', 'src/'), false);
  assert.equal(matchesPattern('packages/go/README.md', '*.md'), true);
  assert.equal(matchesPattern('Package.swift', 'Package.swift'), true);
  assert.equal(matchesPattern('packages/swift/Package.swift', 'Package.swift'), false);
});

test('a port change runs only that port', () => {
  assert.deepEqual(on(repoMap, ['packages/go/bucket.go']), ['go']);
  assert.deepEqual(on(repoMap, ['packages/swift/Sources/Versimo/Bucket.swift']), ['swift']);
});

test('a TypeScript change runs TypeScript and the API that uses it', () => {
  assert.deepEqual(on(repoMap, ['src/bucket.ts']), ['api', 'e2e', 'kotlin', 'swift', 'ts']);
});

test('a TypeScript or spec change also runs the Kotlin and Swift ports, so vectors are proved in each', () => {
  assert.deepEqual(on(repoMap, ['src/bucket.ts']), ['api', 'e2e', 'kotlin', 'swift', 'ts']);
  assert.deepEqual(on(repoMap, ['schema/module-record.schema.json']), ['api', 'e2e', 'go', 'kotlin', 'python', 'spec', 'swift', 'ts']);
  assert.deepEqual(on(repoMap, ['packages/kotlin/build.gradle.kts']), ['kotlin']);
  assert.deepEqual(on(repoMap, ['Package.swift']), ['swift']);
});

test('an API change runs the API and the end to end test', () => {
  assert.deepEqual(on(repoMap, ['api/src/app.ts']), ['api', 'e2e']);
});

test('a test vector change runs every language, through what uses them', () => {
  assert.deepEqual(on(repoMap, ['spec/vectors.json']), ['api', 'e2e', 'go', 'kotlin', 'python', 'spec', 'swift', 'ts']);
});

test('the end to end test runs for the library and the API, not for another language', () => {
  assert.deepEqual(on(repoMap, ['e2e/release-journey.test.ts']), ['e2e']);
  assert.ok(on(repoMap, ['api/src/app.ts']).includes('e2e'));
  assert.ok(!on(repoMap, ['packages/python/src/versimo/client.py']).includes('e2e'));
});

test('docs alone run nothing', () => {
  const r = affectedModules(repoMap, ['docs/usage.md', 'README.md', 'packages/python/README.md', '']);
  assert.deepEqual(on(repoMap, ['docs/usage.md', 'README.md']), []);
  assert.equal(r.all, false);
});

test('an unknown file runs everything and says which file', () => {
  const r = affectedModules(repoMap, ['.github/workflows/ci.yml', 'docs/a.md']);
  assert.equal(r.all, true);
  assert.deepEqual(r.unmatched, ['.github/workflows/ci.yml']);
  assert.ok(Object.values(r.modules).every(Boolean));
});

test('uses is followed all the way up', () => {
  const map: AffectedMap = {
    modules: { a: { paths: ['a/'] }, b: { paths: ['b/'], uses: ['a'] }, c: { paths: ['c/'], uses: ['b'] }, d: { paths: ['d/'] } },
  };
  assert.deepEqual(on(map, ['a/x']), ['a', 'b', 'c']);
  assert.deepEqual(on(map, ['./c/x']), ['c']);
});

test('the nightly run turns every module on', () => {
  assert.ok(Object.values(allModules(repoMap).modules).every(Boolean));
});

test('a broken map is refused', () => {
  assert.deepEqual(validateAffectedMap(repoMap), []);
  const bad: AffectedMap = { modules: { a: { paths: [], uses: ['a', 'z'] } } };
  assert.deepEqual(validateAffectedMap(bad), ['a: paths must list at least one path', 'a: cannot use itself', 'a: uses unknown module z']);
  assert.throws(() => affectedModules(bad, ['a/x']), /Invalid affected map/);
});

test('a file moved out of a module still tests that module, as git diff --no-renames lists both sides', () => {
  assert.deepEqual(on(repoMap, ['packages/go/bucket.go', 'docs/bucket.go']), ['go']);
});
