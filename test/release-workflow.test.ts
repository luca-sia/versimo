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

// PyPI shows this README for each release and it cannot be edited after the upload.
test('the Python README installs from PyPI', () => {
  const install = read('packages/python/README.md').match(/## Install\n[\s\S]*?```sh\n([\s\S]*?)```/)?.[1];
  assert.equal(install?.trim(), 'pip install versimo');
});

test('CONTRIBUTING names the PyPI trusted publisher setup', () => {
  const releases = read('CONTRIBUTING.md').match(/## Releases\n([\s\S]*?)\n## /)?.[1] ?? '';
  for (const value of ['trusted publisher', '`luca-sia/versimo`', '`release.yml`', '`pypi`']) {
    assert.ok(releases.includes(value), value);
  }
});

test('every publish job runs only on a published release', () => {
  assert.match(workflow, /on:\n {2}release:\n {4}types: \[published\]/);
  assert.doesNotMatch(workflow, /workflow_dispatch/);
});

test('the Python package ships the licence text and no deprecated licence classifier', () => {
  assert.equal(read('packages/python/LICENSE'), read('LICENSE'));
  assert.doesNotMatch(read('packages/python/pyproject.toml'), /"License ::/);
});

// PyPI shows this README on the project page, where relative links lead nowhere.
test('the Python README has no relative links', () => {
  assert.doesNotMatch(read('packages/python/README.md'), /\]\((?!https:\/\/|#)/);
});

// npm@latest can move to a major that drops the Node version this job uses.
test('the npm job holds npm to major 11', () => {
  assert.match(job('npm'), /npm install -g npm@11\n/);
});

test('the main README installs Python and Kotlin from the published packages', () => {
  const readme = read('README.md');
  assert.match(readme, /\| `pip install versimo` \|/);
  assert.match(readme, /`dev\.versimo:versimo` from GitHub Packages, which needs a GitHub token/);
  assert.doesNotMatch(readme, /git\+https|publishToMavenLocal/);
});

// GitHub Packages refuses a download without a token, even for a public repository.
test('the Kotlin README shows how to install from GitHub Packages with a token', () => {
  const install = read('packages/kotlin/README.md').match(/## Install\n([\s\S]*?)\n## /)?.[1] ?? '';
  for (const value of ['https://maven.pkg.github.com/luca-sia/versimo', 'read:packages', 'credentials', 'implementation("dev.versimo:versimo:']) {
    assert.ok(install.includes(value), value);
  }
});
