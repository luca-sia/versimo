import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { linesInDiff, MAX_LINE_COMMENTS, splitReview } from '../src/review-points.js';

const added = (path: string, lines: string[]) =>
  [`diff --git a/${path} b/${path}`, 'new file mode 100644', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join('\n');

const files = added('src/files.ts', [
  "import type { Store } from './store.js';",
  '',
  '/** Moves a file. */',
  'export async function moveFile(store: Store, from: string, to: string): Promise<void> {',
  '  const data = await store.read(from);',
  '  store.write(to, data);',
  '  await store.remove(from);',
  '}',
]);
const reports = added('src/reports.ts', Array.from({ length: 20 }, (_, i) => `const row${i + 1} = ${i + 1};`));
const diff = `${files}\n${reports}`;

describe('lines of a diff', () => {
  it('counts added and unchanged lines of the new version, and never removed ones', () => {
    const lines = linesInDiff(
      ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -10,3 +20,3 @@ fn', ' same', '-old', '+new', ' end', '\\ No newline at end of file', '@@ -40 +50 @@', '-x', '+y'].join('\n'),
    );
    assert.deepEqual([...lines.get('a.ts')!], [[20, 'same'], [21, 'new'], [22, 'end'], [50, 'y']]);
  });

  it('does not take a changed line for a file header, and leaves out a removed file', () => {
    const lines = linesInDiff(
      ['diff --git a/a.md b/a.md', '--- a/a.md', '+++ b/a.md', '@@ -1 +1,2 @@', '--- b/x', '+++ b/fake.ts', '+two', 'diff --git a/gone.ts b/gone.ts', '--- a/gone.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-x'].join('\n'),
    );
    assert.deepEqual([...lines.keys()], ['a.md']);
    assert.deepEqual([...lines.get('a.md')!], [[1, '++ b/fake.ts'], [2, 'two']]);
  });
});

describe('points on their lines', () => {
  it('puts each point on its line and keeps the fix under it', () => {
    const { body, comments } = splitReview(
      [
        'Needs changes',
        '',
        '1. **src/files.ts:6 – not awaited**  ',
        '   *Fix*: await it.',
        '',
        '   ```ts',
        '   - await store.write(to, data);',
        '   ```',
        '',
        '2. `src/reports.ts` (line 12) is wrong',
        '- Add a changelog entry',
      ].join('\n'),
      diff,
    );
    assert.deepEqual(comments, [
      { path: 'src/files.ts', line: 6, body: '**src/files.ts:6 – not awaited**  \n*Fix*: await it.\n\n```ts\n- await store.write(to, data);\n```' },
      { path: 'src/reports.ts', line: 12, body: '`src/reports.ts` (line 12) is wrong' },
    ]);
    assert.equal(body, 'Needs changes\n\n2 points are on the lines they are about.\n\n- Add a changelog entry');
  });

  it('uses the line that holds the quoted code when the model counted wrong', () => {
    const at = (text: string) => splitReview(`Needs changes\n${text}`, diff).comments[0]?.line;
    assert.equal(at('- src/files.ts:8 does not await `store.write(to, data)`'), 6);
    assert.equal(at('- src/files.ts:80 does not await `store.write(to, data)`'), 6);
    assert.equal(at('- src/files.ts:6 use `await store.write(to, data)`'), 6);
    assert.equal(at('- src/files.ts:6 runs `store.write(to, data)` before `await store.remove(from)`'), 6);
    // Short code in backticks must not shift which text counts as quoted.
    assert.equal(at('- src/files.ts:8 gives `NaN` since `store.write(to, data)` is not awaited, not `0`'), 6);
    assert.equal(at('- src/files.ts:8 does not await `store.write`, so `store.remove(from)` runs too early'), 6);
    assert.equal(at('- src/files.ts:5 is wrong in `moveFile`'), 5);
    assert.equal(at('- src/files.ts:80 is wrong'), undefined);
  });

  it('reads points with no list marker, and list items inside a point as part of it', () => {
    const { comments } = splitReview('Needs changes\n\nsrc/files.ts:6: not awaited.\nFix: await it.\n\n**src/reports.ts, line 3**\n  - input 0\n  - gives 1', diff);
    assert.deepEqual(comments.map((c) => [c.path, c.line]), [['src/files.ts', 6], ['src/reports.ts', 3]]);
    assert.equal(comments[0]!.body, 'src/files.ts:6: not awaited.\nFix: await it.');
    assert.match(comments[1]!.body, /input 0\n {2}- gives 1$/);
  });

  it('keeps the review as it is when no point names a line of the change', () => {
    for (const text of ['Looks good', 'Needs changes\n- src/other.ts:6 is wrong', 'Needs changes\n- docs/src/files.ts:6 is wrong', 'Needs changes\n- add tests for src/files.ts']) {
      assert.deepEqual(splitReview(text, diff), { body: text, comments: [] });
    }
    assert.deepEqual(splitReview('Needs changes\n- src/files.ts:6 x', ''), { body: 'Needs changes\n- src/files.ts:6 x', comments: [] });
  });

  it('ends a point at a heading and loses no text', () => {
    const { body, comments } = splitReview('Needs changes\nTwo things.\n- src/files.ts:6 not awaited\n## Summary\nFix it.', diff);
    assert.equal(comments[0]!.body, 'src/files.ts:6 not awaited');
    assert.equal(body, 'Needs changes\n\n1 point is on the line it is about.\n\nTwo things.\n## Summary\nFix it.');
  });

  it(`puts at most ${MAX_LINE_COMMENTS} points on lines and keeps the rest in the review`, () => {
    const many = Array.from({ length: MAX_LINE_COMMENTS + 2 }, (_, i) => `- src/reports.ts:${(i % 20) + 1} point ${i + 1}.`);
    const { body, comments } = splitReview(['Needs changes', ...many].join('\n'), diff);
    assert.equal(comments.length, MAX_LINE_COMMENTS);
    assert.match(body, /point 21\.\n- src\/reports\.ts:2 point 22\.$/);
  });
});
