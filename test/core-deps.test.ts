import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const VENDORS = /posthog|datadog|appconfig/i;

function walk(entry: string, seen = new Set<string>()): Set<string> {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  const text = readFileSync(new URL(entry, import.meta.url), 'utf8');
  for (const m of text.matchAll(/(?:from|import)\s*\(?\s*'(\.[^']+)'/g)) {
    const next = new URL(m[1]!.replace(/\.js$/, '.ts'), new URL(entry, import.meta.url)).pathname;
    walk(new URL(`file://${next}`).href, seen);
  }
  return seen;
}

test('the core never references a vendor adapter', () => {
  const files = new Set([...walk('../src/index.ts'), ...walk('../src/node.ts')]);
  assert.ok(files.size > 5);
  for (const file of files) {
    const text = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.equal(VENDORS.test(text), false, `${file} references a vendor`);
  }
});
