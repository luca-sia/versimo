import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const linesOf = (text: string): string[] => {
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  return lines;
};

interface MapSource {
  path: string;
  line: number;
  label: string;
}

interface AppMap {
  components: { id: string; sources?: MapSource[] }[];
}

const appMap = (): AppMap => JSON.parse(read('.archify/app-map/map.json')) as AppMap;

const swiftSource = (): MapSource => {
  const source = appMap()
    .components.flatMap((component) => component.sources ?? [])
    .find((item) => item.label === 'Swift runtime');
  assert.ok(source, 'map.json should have a Swift runtime source');
  return source;
};

test('app map cites the Swift runtime declaration', () => {
  const source = swiftSource();
  assert.equal(source.path, 'packages/swift/Sources/Versimo/Runtime.swift');
  const lines = linesOf(read(source.path));
  assert.ok(
    lines.some((line) => line.includes('public actor VersimoRuntime')),
    'Runtime.swift should declare public actor VersimoRuntime',
  );
  assert.ok(source.line >= 1, 'map.json should cite a positive line');
});

test('app map points the umbrella map at the luca-sia/lucasia folder', () => {
  const line = linesOf(read('.archify/app-map/map.md')).find((item) =>
    item.startsWith('- Umbrella map:'),
  );
  assert.ok(line, 'map.md should list the umbrella map');
  assert.equal(line, '- Umbrella map: `luca-sia/lucasia` `.archify/app-map/`');
  assert.ok(!line.includes('PR 1195'));
});

test('app map html carries the same Swift citation as map.json', () => {
  const jsonSource = swiftSource();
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
  assert.equal(source.path, jsonSource.path);
  assert.equal(source.line, jsonSource.line);
  assert.ok(source.href.endsWith(`${jsonSource.path}#L${jsonSource.line}`));
});

test('every source in map.json exists at its cited line', () => {
  for (const component of appMap().components) {
    for (const source of component.sources ?? []) {
      assert.ok(existsSync(new URL(`../${source.path}`, import.meta.url)), `${source.path} should exist`);
      const lines = linesOf(read(source.path));
      assert.ok(source.line >= 1, `${source.path}:${source.line} should be a positive line`);
      assert.ok(source.line <= lines.length, `${source.path}:${source.line} should be inside ${lines.length} lines`);
    }
  }
});
