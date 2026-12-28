import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type EarlierComment, gitPath, linesInDiff, MAX_LINE_COMMENTS, splitReview } from '../src/review-points.js';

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

  it('keeps a closing paragraph in the review, and an explanation with its point', () => {
    const closed = splitReview('Needs changes\n- src/files.ts:6 not awaited\n  - fix: await it\n\nFix it.\nThen test it.', diff);
    assert.equal(closed.comments[0]!.body, 'src/files.ts:6 not awaited\n- fix: await it');
    assert.equal(closed.body, 'Needs changes\n\n1 point is on the line it is about.\n\nFix it.\nThen test it.');
    // Text at the edge under every point is how this review explains them.
    const { body, comments } = splitReview('Needs changes\n1. src/files.ts:6 a\n\nNot awaited.\n\n2. src/files.ts:7 b\n\nRuns early.', diff);
    assert.deepEqual(comments.map((c) => c.body), ['src/files.ts:6 a\n\nNot awaited.', 'src/files.ts:7 b\n\nRuns early.']);
    assert.equal(body, 'Needs changes\n\n2 points are on the lines they are about.');
  });

  it('puts one comment on a line and keeps a second point about it in the review', () => {
    const { body, comments } = splitReview('Needs changes\n- src/files.ts:6 not awaited\n- src/files.ts:6 no return\n- src/reports.ts:6 wrong', diff);
    assert.deepEqual(comments.map((c) => [c.path, c.line]), [['src/files.ts', 6], ['src/reports.ts', 6]]);
    assert.match(body, /- src\/files\.ts:6 no return$/);
  });

  it('finds a file whatever the case of its name, but never the wrong one of two', () => {
    const at = (name: string, change: string) => splitReview(`Needs changes\n- ${name}:1 is wrong`, change).comments.map((c) => c.path);
    const both = `${added('src/foo.ts', ['a'])}\n${added('src/Foo.ts', ['b'])}`;
    assert.deepEqual(at('src/Foo.ts', both), ['src/Foo.ts']);
    assert.deepEqual(at('src/foo.ts', both), ['src/foo.ts']);
    assert.deepEqual(at('src/FOO.ts', both), []);
    assert.deepEqual(at('SRC/files.ts', diff), ['src/files.ts']);
  });

  it('reads a review full of blanks without delay', () => {
    for (const part of [' ', '\n', ' \n', '*', ' at ', '- ', '`', '```\n', '(', ': ']) {
      const blanks = part.repeat(20_000 / part.length);
      const start = performance.now();
      splitReview(`Needs changes\n- src/files.ts${blanks}x\n- src/files.ts:6 is wrong ${blanks}\n${blanks}x`, diff);
      const took = performance.now() - start;
      assert.ok(took < 500, `${JSON.stringify(part)} took ${Math.round(took)} ms`);
    }
  });

  it(`puts at most ${MAX_LINE_COMMENTS} points on lines and keeps the rest in the review`, () => {
    const many = Array.from({ length: MAX_LINE_COMMENTS + 2 }, (_, i) => `- src/reports.ts:${i + 1} point ${i + 1}.`);
    const long = added('src/reports.ts', many);
    const { body, comments } = splitReview(['Needs changes', ...many].join('\n'), long);
    assert.equal(comments.length, MAX_LINE_COMMENTS);
    assert.match(body, /point 21\.\n- src\/reports\.ts:22 point 22\.$/);
  });
});

describe('points on code an earlier review commented on', () => {
  const split = (text: string, earlier: EarlierComment[], limit?: number) => splitReview(`Needs changes\n${text}`, diff, { earlier, limit });
  const before = (over: Partial<EarlierComment>): EarlierComment => ({ path: 'src/files.ts', line: 6, code: '  store.write(to, data);', body: 'Wrong', ...over });

  it('keeps a point on the same line in the review, also when the line has moved', () => {
    for (const line of [6, 40, null]) {
      const { body, comments } = split('- src/files.ts:6 is not awaited\n- src/files.ts:5 is wrong', [before({ line })]);
      assert.deepEqual(comments.map((c) => c.line), [5]);
      assert.equal(body, 'Needs changes\n\n1 point is on the line it is about.\n\n- src/files.ts:6 is not awaited');
    }
  });

  it('does not take the name of another file in the change for quoted code', () => {
    const diff = `${files}\n${added('src/store.ts', ['export {};'])}`;
    for (const name of ['src/store.ts', 'store.ts', 'store.ts:1']) {
      const importing = diff.replace("'./store.js'", "'../src/store.ts'");
      assert.equal(splitReview(`- src/files.ts:6 does not match \`${name}\``, importing).comments[0]?.line, 6, name);
    }
  });

  it('reads file names that git writes in quotes', () => {
    assert.equal(gitPath('"b/caf\\303\\251 \\"x\\"\\t.ts"'), 'b/café "x"\t.ts');
    assert.equal(gitPath('b/plain.ts'), 'b/plain.ts');
    const diff = added('src/x.ts', ['const total = 1;']).replaceAll(/([ab])\/src\/x\.ts/g, '"$1/src/caf\\303\\251.ts"');
    assert.deepEqual([...linesInDiff(diff).keys()], ['src/café.ts']);
    assert.equal(splitReview('- src/café.ts:1 is wrong', diff).comments[0]?.path, 'src/café.ts');
  });

  it('does not take the name of the file for quoted code', () => {
    const readme = added('README.md', ['# Shop', 'See README.md for setup.', '', '[Install](./instal.md)']);
    const nested = added('docs/README.md', ['# Shop', 'See README.md for setup.', '', '[Install](./instal.md)']);
    assert.deepEqual(splitReview('Needs changes\n- `docs/README.md` (line 4): the link in `README.md` is broken.', nested).comments.map((c) => c.line), [4]);
    for (const name of ['`README.md` (line 4)', '`README.md:4`']) {
      assert.deepEqual(splitReview(`Needs changes\n- ${name}: the install link is broken.`, readme).comments.map((c) => c.line), [4]);
    }
  });

  it('keeps a point that quotes the same code on another line in the review', () => {
    const earlier = [before({ line: 7, code: '  await store.remove(from);', body: '`src/files.ts:7` runs before `store.write(to, data)` is done' })];
    assert.equal(split('- `src/files.ts:6`: await `store.write(to, data)`', earlier).comments.length, 0);
    // The file name itself is no quote.
    assert.equal(split('- `src/files.ts:5` is wrong', earlier).comments.length, 1);
  });

  it('comments on the line when its code has changed, or it is in another file', () => {
    assert.equal(split('- src/files.ts:6 is wrong', [before({ code: '  store.write(to);' })]).comments.length, 1);
    assert.equal(split('- src/files.ts:6 is wrong', [before({ path: 'src/reports.ts' })]).comments.length, 1);
  });

  it('matches text that stands on several lines only on the same line', () => {
    const twice = added('src/two.ts', ['return null;', 'x();', 'return null;']);
    const at = (line: number) => splitReview('Needs changes\n- src/two.ts:3 is wrong', twice, { earlier: [before({ path: 'src/two.ts', code: 'return null;', line })] }).comments.length;
    assert.equal(at(3), 0);
    assert.equal(at(1), 1);
  });

  it('counts earlier comments towards the limit, and keeps the points past it in the review', () => {
    const points = [1, 2, 3].map((n) => `- src/reports.ts:${n} is wrong`).join('\n');
    const { body, comments } = split(points, [before({}), before({})], 4);
    assert.deepEqual(comments.map((c) => c.line), [1, 2]);
    assert.match(body, /- src\/reports\.ts:3 is wrong/);
    const full = split(points, [before({}), before({})], 2);
    assert.equal(full.comments.length, 0);
    assert.equal(full.body, `Needs changes\n${points}`);
  });
});
