import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');

/** The lines of one top-level job, from its key to the next job key. */
function job(name: string): string {
  const lines = workflow.split('\n');
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.ok(start >= 0, `ci.yml has a ${name} job`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {2}[a-z][a-z-]*:$/.test(line));
  return rest.slice(0, end < 0 ? undefined : end).join('\n');
}

describe('ci.yml lint job', () => {
  it('runs check:package after lint', () => {
    const lint = job('lint');
    const lintStep = lint.indexOf('- run: npm run lint');
    const packageStep = lint.indexOf('- run: npm run check:package');
    assert.ok(lintStep >= 0, 'the lint job runs npm run lint');
    assert.ok(packageStep > lintStep, 'the lint job runs npm run check:package after npm run lint');
  });
});
