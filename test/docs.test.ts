import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const list = (path: string): string[] => readdirSync(new URL(`../${path}`, import.meta.url)).sort();

test('README links to every page in docs/', () => {
  const readme = read('README.md');
  for (const file of list('docs').filter((name) => name.endsWith('.md'))) {
    assert.ok(readme.includes(`(docs/${file})`), `README.md should link to docs/${file}`);
  }
});

test('docs/api.md matches HistoryEntry, TransitionOptions, RuntimeOptions and VersimoRuntime', () => {
  const doc = read('docs/api.md');
  const history = doc.match(/interface HistoryEntry \{[\s\S]*?\}/)?.[0] ?? '';
  const transition = doc.match(/interface TransitionOptions \{[\s\S]*?\}/)?.[0] ?? '';
  const runtime = doc.match(/interface RuntimeOptions \{[\s\S]*?\}/)?.[0] ?? '';
  assert.match(history, /\breason\?:\s*string;/);
  assert.match(transition, /\breason\?:\s*string;/);
  for (const field of ['fetch?: typeof fetch;', 'now?: () => number;', 'random?: () => number;']) {
    assert.ok(runtime.includes(field), `RuntimeOptions should include ${field}`);
  }
  assert.match(doc, /VersimoRuntime` with[^\n]*`source`/);
});

test('docs/porting.md lists every section of spec/vectors.json', () => {
  const doc = read('docs/porting.md');
  const vectors = JSON.parse(read('spec/vectors.json')) as Record<string, unknown>;
  const meta = new Set(['description', 'format', 'notes']);
  for (const key of Object.keys(vectors)) {
    if (meta.has(key)) continue;
    const expected = key === 'semver' ? '`semver.compare`' : `\`${key}\``;
    assert.ok(doc.includes(`| ${expected} |`), `docs/porting.md vectors table should include ${key}`);
  }
});

test('docs/registry.md names both migrations required for saving a registry', () => {
  const doc = read('docs/registry.md');
  assert.ok(doc.includes('0009_registries.sql'));
  assert.ok(doc.includes('0017_registry_history.sql'));
});

test('docs/usage.md OpenFeature table covers INVALID_CONTEXT', () => {
  const doc = read('docs/usage.md');
  assert.ok(doc.includes('`INVALID_CONTEXT`'));
});

test('packages/python/README.md documents Client rollout and health helpers', () => {
  const doc = read('packages/python/README.md');
  assert.match(doc, /Client\([^)]*rollout=None/);
  assert.ok(doc.includes('`evaluate_health`'));
  assert.ok(doc.includes('`check_health`'));
});

test('packages/swift/README.md install version matches package.json', () => {
  const version = (JSON.parse(read('package.json')) as { version: string }).version;
  const doc = read('packages/swift/README.md');
  assert.ok(doc.includes(`from: "${version}"`), `Swift README should use from: "${version}"`);
});

test('api/README.md lists every migration, deploy action and ai-patch route', () => {
  const doc = read('api/README.md');
  const dataSection = doc.slice(doc.indexOf('## Data'), doc.indexOf('## Issue reports'));
  const firstDeploy = doc.slice(doc.indexOf('## First deploy'), doc.indexOf('## Edge cache for records'));
  for (const file of list('api/migrations').filter((name) => name.endsWith('.sql'))) {
    assert.ok(dataSection.includes(`migrations/${file}`), `api/README.md Data should mention ${file}`);
    assert.ok(firstDeploy.includes(`migrations/${file}`), `api/README.md First deploy should mention ${file}`);
  }
  const endpoints = doc.slice(doc.indexOf('## Endpoints'), doc.indexOf('## GitHub app'));
  assert.ok(endpoints.includes('`POST /api/projects/:id/modules/:module/ai-patch`'));

  const workflow = read('.github/workflows/deploy-api.yml');
  const actions = workflow.match(/options:\s*\[([^\]]+)\]/)?.[1]?.split(',').map((s) => s.trim()) ?? [];
  const deployCi = doc.slice(doc.indexOf('## Deploying from CI'), doc.indexOf('## Registering the GitHub app'));
  for (const action of actions) {
    assert.ok(deployCi.includes(`\`${action}\``), `api/README.md Deploying from CI should mention ${action}`);
  }
});
