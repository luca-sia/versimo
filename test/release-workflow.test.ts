import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const workflow = read('.github/workflows/release.yml');

const job = (name: string): string => {
  const match = workflow.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z0-9-]+:\\n|(?![\\s\\S]))`, 'm'));
  assert.ok(match, `release.yml has a ${name} job`);
  return match[1] ?? "";
};

test('one version across the npm, Python and Kotlin packages', () => {
  const npm = JSON.parse(read('package.json')).version;
  const python = read('packages/python/pyproject.toml').match(/^version = "([^"]+)"/m)?.[1];
  const kotlin = read('packages/kotlin/build.gradle.kts').match(/^version = "([^"]+)"/m)?.[1];
  assert.equal(python, npm);
  assert.equal(kotlin, npm);
});

test('release publishes Python to PyPI with trusted publishing and no stored token', () => {
  const pypi = job('pypi');
  assert.match(pypi, /id-token: write/);
  assert.match(pypi, /python -m unittest discover -s tests/);
  assert.match(pypi, /pypa\/gh-action-pypi-publish@/);
  assert.match(pypi, /working-directory: packages\/python/);
  assert.doesNotMatch(pypi, /secrets\./);
  assert.doesNotMatch(pypi, /password:/);
});

test('release publishes Kotlin to Maven after its tests', () => {
  const maven = job('maven');
  assert.match(maven, /gradle test/);
  assert.match(maven, /gradle publish\b/);
  assert.match(maven, /working-directory: packages\/kotlin/);
  assert.match(maven, /packages: write/);
});

test('every publish job runs only on a published release', () => {
  assert.match(workflow, /on:\n {2}release:\n {4}types: \[published\]/);
  assert.doesNotMatch(workflow, /workflow_dispatch/);
});
