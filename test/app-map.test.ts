import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

interface MapSource {
  path: string;
  line: number;
  label: string;
}

interface AppMap {
  components: { id: string; sources?: MapSource[] }[];
}

const appMap = (): AppMap => JSON.parse(read('.archify/app-map/map.json')) as AppMap;

test('app map cites the Swift runtime declaration', () => {
  const source = appMap()
    .components.flatMap((component) => component.sources ?? [])
    .find((item) => item.label === 'Swift runtime');
  assert.ok(source, 'map.json should have a Swift runtime source');
  assert.equal(source.path, 'packages/swift/Sources/Versimo/Runtime.swift');
  const lines = read(source.path).split('\n');
  const declaration = lines.findIndex((line) => line.includes('public actor VersimoRuntime')) + 1;
  assert.ok(declaration > 0, 'Runtime.swift should declare public actor VersimoRuntime');
  assert.equal(source.line, declaration);
  assert.equal(source.line, 179);
});

test('app map points the umbrella map at the luca-sia/lucasia folder', () => {
  const line = read('.archify/app-map/map.md').split('\n')[12];
  assert.equal(line, '- Umbrella map: `luca-sia/lucasia` `.archify/app-map/`');
  assert.ok(!line.includes('PR 1195'));
});

test('app map html carries the same Swift citation as map.json', () => {
  const html = read('.archify/app-map/map.html');
  const match = html.match(
    /<script id="archify-source-evidence-data" type="application\/json">([\s\S]*?)<\/script>/,
  );
  assert.ok(match, 'map.html should carry the source evidence data');
  const body = match[1];
  assert.ok(body, 'map.html evidence data should not be empty');
  const evidence = JSON.parse(body) as {
    nodes: { ports: { path: string; line: number; label: string; href: string }[] };
  };
  const source = evidence.nodes.ports.find((item) => item.label === 'Swift runtime');
  assert.ok(source, 'map.html evidence should have a Swift runtime source');
  assert.equal(source.path, 'packages/swift/Sources/Versimo/Runtime.swift');
  assert.equal(source.line, 179);
  assert.ok(source.href.endsWith('packages/swift/Sources/Versimo/Runtime.swift#L179'));
  assert.ok(!html.includes('packages/swift/Sources/Versimo/Runtime.swift#L71'));
});

test('every source in map.json exists at its cited line', () => {
  for (const component of appMap().components) {
    for (const source of component.sources ?? []) {
      assert.ok(existsSync(new URL(`../${source.path}`, import.meta.url)), `${source.path} should exist`);
      const lines = read(source.path).split('\n');
      assert.ok(source.line >= 1, `${source.path}:${source.line} should be a positive line`);
      assert.ok(source.line <= lines.length, `${source.path}:${source.line} should be inside ${lines.length} lines`);
    }
  }
});
