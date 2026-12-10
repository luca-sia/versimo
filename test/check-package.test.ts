import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findProblems } from '../scripts/check-package.js';

test('clean build output passes', () => {
  const files = [
    { path: 'dist/cli.js', text: '#!/usr/bin/env node\nconst url = "https://versimo.dev/a//b";\nconst re = /\\/\\*x/;\nconst t = `${1} // not a comment`;\n' },
    { path: 'dist/index.d.ts', text: 'export declare function f(): void;\n' },
    { path: 'README.md', text: 'Set VERSIMO_DEPLOY_KEY=vdk_... from your secret store.' },
    { path: 'package.json', text: '{}' },
  ];
  assert.deepEqual(findProblems(files), []);
});

test('comments in shipped code fail', () => {
  const problems = findProblems([
    { path: 'dist/a.js', text: '// note\nexport const a = 1; /* why */\n' },
    { path: 'dist/a.d.ts', text: '/** Docs. */\nexport declare const a = 1;\n' },
  ]);
  assert.deepEqual(problems, ['dist/a.js: 2 comments', 'dist/a.d.ts: 1 comment']);
});

test('source maps fail', () => {
  const problems = findProblems([
    { path: 'dist/a.js.map', text: '{}' },
    { path: 'dist/b.js', text: 'export {};\n' + '//# source' + 'MappingURL=b.js.map' },
  ]);
  assert.ok(problems.includes('dist/a.js.map: source map'));
  assert.ok(problems.includes('dist/b.js: source map link'));
});

test('secrets and internal names fail', () => {
  const key = 'sk-ant-' + 'a'.repeat(30);
  const problems = findProblems([
    { path: 'docs/usage.md', text: `export ANTHROPIC_API_KEY=${key}` },
    { path: 'docs/api.md', text: 'postgres://' + 'app:hunter22@db.example.com/x' },
    { path: 'docs/ci.md', text: 'Kept in ' + '1Password.' },
  ]);
  assert.deepEqual(problems, [
    'docs/usage.md: possible Anthropic key',
    'docs/api.md: possible connection string with a password',
    'docs/ci.md: internal name "' + '1Password"',
  ]);
});

test('files outside the package layout fail', () => {
  assert.deepEqual(findProblems([{ path: 'src/index.ts', text: '' }]), ['src/index.ts: not a file the package should ship']);
});
