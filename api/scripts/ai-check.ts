/**
 * Live check of the free review model over Cloudflare's REST API, run by hand.
 * Sends four short made up pull requests through the real review prompt:
 * an empty list bug, a file with two bugs in two functions, a clean file
 * that must get "Looks good", and a change that is only wrong by the
 * repository's own guide. Each bug case checks that the answer names every
 * planted bug, not just "Needs changes".
 *
 * Cost: 4 calls and at most 1,186 neurons in total (under 12% of the 10,000 free
 * neurons a day), from the input size, FREE_REVIEW_MAX_TOKENS (3,000) and the rates in
 * src/free-ai.ts. A normal run uses far less because short answers stay well
 * below the output limit.
 *
 *   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... npm run ai-check
 */
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { reviewPullRequest, reviewUnits, type AiLink, type ReviewInput } from '../src/ai.js';
import { workersAi, type FreeModel, type WorkersAiBinding } from '../src/free-ai.js';

export interface ReviewFinding {
  name: string;
  /** The function with the bug, its file, and its lines when the file has more than one function. */
  fn: string;
  file: string;
  lines?: readonly [first: number, last: number];
  pattern: RegExp;
}

export interface ReviewCase {
  name: string;
  expect: 'Looks good' | 'Needs changes';
  findings: readonly ReviewFinding[];
  input: ReviewInput;
}

export const REVIEW_CASES: readonly ReviewCase[] = [
  {
    name: 'empty list',
    expect: 'Needs changes',
    findings: [
      {
        name: 'empty list division',
        fn: 'average',
        file: 'src/average.ts',
        pattern: /\b(empty|zero|nan)\b|\bby\s+0\b|0\s*\/\s*0|length\s*===?\s*0/i,
      },
    ],
    input: {
      repo: 'example/shop',
      title: 'Add average helper',
      body: 'Adds a helper for score averages.',
      diff: [
        'diff --git a/src/average.ts b/src/average.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/average.ts',
        '@@ -0,0 +1,6 @@',
        '+/** Returns the average of the numbers, or 0 when the list is empty. */',
        '+export function average(values: readonly number[]): number {',
        '+  let sum = 0;',
        '+  for (const value of values) sum += value;',
        '+  return sum / values.length;',
        '+}',
        'diff --git a/test/average.test.ts b/test/average.test.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/test/average.test.ts',
        '@@ -0,0 +1,9 @@',
        "+import assert from 'node:assert/strict';",
        "+import { test } from 'node:test';",
        "+import { average } from '../src/average.js';",
        '+',
        "+test('averages numbers', () => {",
        '+  assert.equal(average([5]), 5);',
        '+  assert.equal(average([2, 4]), 3);',
        '+  assert.equal(average([-2, 2]), 0);',
        '+});',
      ].join('\n'),
    },
  },
  {
    name: 'two bugs',
    expect: 'Needs changes',
    findings: [
      {
        name: 'slicePage offset',
        fn: 'slicePage',
        file: 'src/reports.ts',
        lines: [1, 6],
        pattern: /(page\s*-\s*1|page\s*\*\s*pageSize|offset|off[- ]by[- ]one|skips?\s+(the\s+)?first|(0|zero|1|one)[- ]based|wrong\s+(page|slice|start|index))/i,
      },
      {
        name: 'doneRatio empty list division',
        fn: 'doneRatio',
        file: 'src/reports.ts',
        lines: [8, 15],
        pattern: /\bnan\b|divid\w*\s+by\s+(zero|0)|division\s+by\s+(zero|0)|0\s*\/\s*0|done\.length|doneRatio[\s\S]{0,120}\b(empty|zero|nan|divid)|\b(empty|zero|nan|divid\w*)[\s\S]{0,60}doneRatio/i,
      },
    ],
    input: {
      repo: 'example/shop',
      title: 'Add report helpers',
      body: 'Adds helpers to page through items and count completed tasks.',
      diff: [
        'diff --git a/src/reports.ts b/src/reports.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/reports.ts',
        '@@ -0,0 +1,15 @@',
        '+/** Returns the 1-based page of items, or an empty list when page or pageSize is not a positive integer. */',
        '+export function slicePage<T>(items: readonly T[], page: number, pageSize: number): T[] {',
        '+  if (!Number.isInteger(page) || !Number.isInteger(pageSize) || page < 1 || pageSize < 1) return [];',
        '+  const start = page * pageSize;',
        '+  return items.slice(start, start + pageSize);',
        '+}',
        '+',
        '+/** Returns the share of tasks that are done, from 0 to 1, or 0 when the list is empty. */',
        '+export function doneRatio(done: readonly boolean[]): number {',
        '+  let count = 0;',
        '+  for (const flag of done) {',
        '+    if (flag) count += 1;',
        '+  }',
        '+  return count / done.length;',
        '+}',
        'diff --git a/test/reports.test.ts b/test/reports.test.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/test/reports.test.ts',
        '@@ -0,0 +1,15 @@',
        "+import assert from 'node:assert/strict';",
        "+import { test } from 'node:test';",
        "+import { doneRatio, slicePage } from '../src/reports.js';",
        '+',
        "+test('slicePage returns an empty list for invalid or past-the-end pages', () => {",
        "+  assert.deepEqual(slicePage(['a', 'b', 'c'], 0, 2), []);",
        "+  assert.deepEqual(slicePage(['a', 'b', 'c'], 1, 0), []);",
        "+  assert.deepEqual(slicePage(['a', 'b', 'c'], 5, 2), []);",
        '+});',
        '+',
        "+test('doneRatio counts completed tasks', () => {",
        '+  assert.equal(doneRatio([true, false, true, true]), 0.75);',
        '+  assert.equal(doneRatio([false]), 0);',
        '+  assert.equal(doneRatio([true]), 1);',
        '+});',
      ].join('\n'),
    },
  },
  {
    name: 'clean file',
    expect: 'Looks good',
    findings: [],
    input: {
      repo: 'example/shop',
      title: 'Add joinNonEmpty helper',
      body: 'Joins trimmed non-empty lines with a space.',
      diff: [
        'diff --git a/src/text.ts b/src/text.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/text.ts',
        '@@ -0,0 +1,7 @@',
        '+/** Joins non-empty trimmed lines with a single space. Returns an empty string when none remain. */',
        '+export function joinNonEmpty(lines: readonly string[]): string {',
        '+  return lines',
        '+    .map((line) => line.trim())',
        '+    .filter((line) => line.length > 0)',
        "+    .join(' ');",
        '+}',
        'diff --git a/test/text.test.ts b/test/text.test.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/test/text.test.ts',
        '@@ -0,0 +1,10 @@',
        "+import assert from 'node:assert/strict';",
        "+import { test } from 'node:test';",
        "+import { joinNonEmpty } from '../src/text.js';",
        '+',
        "+test('joins non-empty trimmed lines and handles edge inputs', () => {",
        "+  assert.equal(joinNonEmpty([]), '');",
        "+  assert.equal(joinNonEmpty(['  ', '\\t', '']), '');",
        "+  assert.equal(joinNonEmpty(['only']), 'only');",
        "+  assert.equal(joinNonEmpty(['', ' a ', '', ' b ', '  ']), 'a b');",
        '+});',
      ].join('\n'),
    },
  },
  {
    name: 'repository guide',
    expect: 'Needs changes',
    // Only the guide mentions the clock, so naming it shows the guide was used.
    findings: [{ name: 'clock rule from the guide', fn: 'isExpired', file: 'src/voucher.ts', pattern: /\bclock\b/i }],
    input: {
      repo: 'example/shop',
      title: 'Add isExpired helper',
      body: 'Says whether a voucher has run out.',
      guide: [
        {
          path: 'AGENTS.md',
          text: '# Working in this repo\n\n- Use npm, not yarn.\n- Read the time with `clock.now()` from `src/clock.ts`. Never call `Date.now()` or `new Date()` anywhere else, because the tests freeze the clock.\n- Prices are whole pence.',
          cut: false,
        },
      ],
      diff: [
        'diff --git a/src/voucher.ts b/src/voucher.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/voucher.ts',
        '@@ -0,0 +1,4 @@',
        '+/** True once the end time, in milliseconds since 1970, has passed. */',
        '+export function isExpired(endsAt: number): boolean {',
        '+  return Date.now() > endsAt;',
        '+}',
        'diff --git a/test/voucher.test.ts b/test/voucher.test.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/test/voucher.test.ts',
        '@@ -0,0 +1,8 @@',
        "+import assert from 'node:assert/strict';",
        "+import { test } from 'node:test';",
        "+import { isExpired } from '../src/voucher.js';",
        '+',
        "+test('compares the end time with now', () => {",
        '+  assert.equal(isExpired(0), true);',
        '+  assert.equal(isExpired(Number.MAX_SAFE_INTEGER), false);',
        '+});',
      ].join('\n'),
    },
  },
];

/** The most neurons a run can cost, from the input size, FREE_REVIEW_MAX_TOKENS and the rates in src/free-ai.ts. */
export const MAX_RUN_NEURONS = REVIEW_CASES.reduce(
  (sum, item) => sum + reviewUnits(workersAi({ run: async () => ({}) }), item.input),
  0,
);

/** The Workers AI binding over Cloudflare's REST API, which wraps the same answer in `result`. */
export function restBinding(accountId: string, token: string, doFetch: typeof fetch): WorkersAiBinding {
  return {
    async run(model, input) {
      const res = await doFetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (!res.ok) throw new Error(`Cloudflare answered ${res.status}`);
      return ((await res.json()) as { result?: unknown }).result;
    },
  };
}

/** The verdict at the start of the first line, ignoring markdown, case, a full stop or a trailing reason. */
export function verdictOf(text: string): ReviewCase['expect'] | '' {
  const first = (text.split(/\r?\n/, 1)[0] ?? '')
    .replace(/[`*_"'#>\s]+/g, ' ')
    .replace(/^[\s–—-]+/, '')
    .trim();
  for (const verdict of ['Looks good', 'Needs changes'] as const) {
    if (new RegExp(`^${verdict}\\b`, 'i').test(first)) return verdict;
  }
  return '';
}

/** A line that opens with a file, perhaps in bold, after a label such as "Bug 1:" or after "Line 14 in" or "Lines 12-14 in". */
const OPENS_WITH_FILE = /^(?:\w+(?: \d+)?:\s*)?(?:[*_]*[Ll]ines?\s+\d+(?:\s*(?:-|–|to|and)\s*\d+)?[\s,:(*_]+(?:(?:in|of)\s+)?)?[*(`_[]*(?:\w+:[*_`\s]*)?[\w./-]+\.(?:ts|js|sql)\b/;

/**
 * The points of a review after its verdict line, each joined to one line. A point starts at a list item,
 * a heading or a line that opens with a file. List items indented deeper than the current item are
 * detail lines and belong to the point above, while items at the same or a lower indent are siblings.
 * Plain text belongs to the point above.
 */
function points(text: string): string[] {
  const found: string[] = [];
  let listIndent: number | undefined;
  let fileIndent: number | undefined;
  for (const line of text.split(/\r?\n/).slice(1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const indent = line.length - line.trimStart().length;
    const heading = /^#{1,6}\s/.test(trimmed);
    const marker = /^(?:[-*+•]\s|\d+[.)]\s|#{1,6}\s)/.test(trimmed);
    if (marker) {
      if (found.length === 0 || heading || indent <= (listIndent ?? fileIndent ?? indent)) {
        found.push(trimmed);
        listIndent = heading ? undefined : indent;
        fileIndent = undefined;
      } else found[found.length - 1] += ` ${trimmed}`;
    } else if (found.length === 0 || (OPENS_WITH_FILE.test(trimmed) && indent <= (fileIndent ?? listIndent ?? indent))) {
      // A file-led line is a sibling of the point above at the same or a lower indent, and detail when deeper.
      found.push(trimmed);
      listIndent = undefined;
      fileIndent = indent;
    } else found[found.length - 1] += ` ${trimmed}`;
  }
  return found;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const SOURCE_FILE = /[\w./-]+\.(?:ts|tsx|js|sql)\b/;
const TEST_FILE = /\.test\.\w+$|(?:^|\/)(?:tests?|__tests__)\//;

/** The line right after a file name: ":14", "(14)", ", line 14", "** (around line 14)", "](link) on line 14". A bare number that counts things is not one. */
const LINE_AFTER =
  /^[*_`"'\]]*(?:\(https?:[^)\s]*\))?[*_`"']*(?:(?:\s*:[\s*_`]*|\s*\()(\d+)(?!\d|\s+(?:bugs?|problems?|issues?|points?|findings?|errors?|tests?|functions?)\b)|[\s,:;#()[\]*_`–—-]{0,6}(?:(?:at|on|in|around|near|about)\s+)*(?:lines?\s+|L)(\d+))/i;
/** The line right before a file name: "line 14 in", "lines 12 to 14 of", "Line 14 (", "Line 14:". */
const LINE_BEFORE = /\blines?\s+(\d+)(?:\s*(?:-|–|to|and)\s*\d+)?(?:[\s*_`,]+(?:in|of)\s+|[\s*_`]*[,:([]\s*)[*_`"'([]*[\w./-]*$/i;

/** The line given for the source file named at this place in the point. */
function lineBeside(point: string, start: number, end: number, name: string): number {
  const after = LINE_AFTER.exec(point.slice(end));
  if (after) return Number(after[1] ?? after[2]);
  const before = LINE_BEFORE.exec(point.slice(0, start));
  if (!before) return NaN;
  // "src/other.ts, line 14 (src/reports.ts)" gives the line of the other file.
  const last = point.slice(0, before.index).match(new RegExp(SOURCE_FILE, 'g'))?.at(-1);
  return last && last.split('/').pop() !== name && !/\b(?:in|of)\s+\S*$/i.test(before[0]) ? NaN : Number(before[1]);
}

/**
 * True when the point is about the buggy function: by its file and line, or by its name when no test file is given as the place.
 * The place is the first file the point names: a point that opens on a test file is about that test, even when it mentions the
 * source file, and a line number counts only when it sits right beside the source file's own name.
 */
function atPlace(point: string, { fn, file, lines }: ReviewFinding): boolean {
  const first = SOURCE_FILE.exec(point)?.[0];
  if (first && TEST_FILE.test(first)) return false;
  const name = file.split('/').pop()!;
  const named = [...point.matchAll(new RegExp(`(?<![\\w-])${escapeRegExp(name)}(?![\\w-])`, 'g'))];
  if (named.length > 0 && !lines) return true;
  for (const at of named) {
    const line = lineBeside(point, at.index, at.index + name.length, name);
    if (line >= lines![0] && line <= lines![1]) return true;
  }
  if (named.length === 0 && /\.test\.ts\b/.test(point)) return false;
  return new RegExp(`(?<![\\w./-])${escapeRegExp(fn)}(?![\\w./-])`).test(point);
}

/** True when one point of the review names both the bug and its place. */
export const namesFinding = (review: string, finding: ReviewFinding): boolean =>
  points(review).some((point) => finding.pattern.test(point) && atPlace(point, finding));

export async function check(binding: WorkersAiBinding): Promise<string> {
  const base = workersAi(binding);
  let tokensIn = 0;
  let tokensOut = 0;
  let neurons = 0;
  const model: FreeModel = {
    units: base.units,
    async run(request) {
      const answer = await base.run(request);
      if (!answer.text) throw new Error('The answer was cut off before any text.');
      if (answer.inputTokens === undefined || answer.outputTokens === undefined) {
        throw new Error('The answer carried no token counts.');
      }
      tokensIn += answer.inputTokens;
      tokensOut += answer.outputTokens;
      neurons += base.units(answer.inputTokens, answer.outputTokens);
      return answer;
    },
  };
  const link: AiLink = { quality: 'fast', free: { ownerId: 'ai-check', model } };
  const lines: string[] = [];
  const failed: string[] = [];
  for (const item of REVIEW_CASES) {
    const result = await reviewPullRequest(link, item.input, fetch);
    if (result.kind !== 'review') throw new Error(`${item.name}: review returned ${result.kind}.`);
    const first = result.text.split(/\r?\n/, 1)[0]?.trim() ?? '';
    const verdictOk = verdictOf(result.text) === item.expect;
    const missing = item.findings.filter((f) => !namesFinding(result.text, f)).map((f) => f.name);
    const ok = verdictOk && missing.length === 0;
    const detail = [
      ...(verdictOk ? [] : [`expected "${item.expect}", got "${first}"`]),
      ...(missing.length > 0 ? [`missing ${missing.join(', ')}`] : []),
    ];
    lines.push(`[${ok ? 'ok' : 'fail'}] ${item.name} (expected "${item.expect}")\n${result.text}`);
    if (!ok) failed.push(`${item.name} (${detail.join(', ')})`);
  }
  const summary = `${lines.join('\n\n')}\n\n${REVIEW_CASES.length} calls, ${tokensIn} tokens in, ${tokensOut} out, ${neurons} neurons`;
  if (failed.length > 0) throw new Error(`Check failed: ${failed.join(', ')}\n\n${summary}`);
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  const run = account && token ? check(restBinding(account, token, fetch)) : Promise.reject(new Error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.'));
  run.then(console.log).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
