/**
 * Compares review prompts and models on the same made up pull requests, run by hand. It counts bugs
 * missed on broken code and alarms raised on clean code, so a prompt cannot look better by finding fault
 * with everything. Every answer is printed. It never touches the app, its database or customer code.
 *
 * It stops before a round that could take it over MAX_NEURONS. Those come from the same 10,000 free
 * neurons a day as the app's free reviews, so do not run it twice on one day with a full budget.
 *
 *   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... npm run ai-compare -- now,now-checked 3
 */
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { reviewPrompt, SYSTEM } from '../src/ai.js';
import { FREE_TIMEOUT_MS, WORKERS_AI_MODEL, type WorkersAiBinding } from '../src/free-ai.js';
import { namesFinding, restBinding, REVIEW_CASES, verdictOf, type ReviewCase } from './ai-check.js';

/** With what users may spend in a day (8,000), this stays inside the 10,000 that are free. */
export const MAX_NEURONS = 2_000;
const MAX_TOKENS = 3_000;
const MAX_RUNS = 5;

const newFile = (path: string, lines: string[]): string =>
  [`diff --git a/${path} b/${path}`, 'new file mode 100644', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join('\n');

const guide = REVIEW_CASES.find((c) => c.input.guide)!.input.guide!;

const source = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').trimEnd();
/** The line in src/release.ts that the large change gets wrong, and what it says there instead. */
export const LARGE_BUG = { right: 'keepLast: changed ? record.current : null,', wrong: 'keepLast: changed ? record.last : null,' } as const;

/** Five broken and four clean changes in all, with the ones from ai-check. */
export const COMPARE_CASES: readonly ReviewCase[] = [
  // Two real files of this repository, about 17 kB, with one bug put in. The other cases are far smaller
  // than most pull requests, so only this one shows the time and the cost of a real review. It comes
  // first because it needs the most room in the budget.
  {
    name: 'one bug in a large change',
    expect: 'Needs changes',
    findings: [{ name: 'the wrong copy is kept as last', fn: 'planRelease', file: 'src/release.ts', pattern: /keepLast/i }],
    input: {
      repo: 'example/shop',
      title: 'Plan native releases and resolve the module registry',
      body: 'Adds the dry run of a native release and the registry of holders and routes. The helpers they import are already on main. Tests come in the next pull request.',
      diff: [
        newFile('src/release.ts', source('src/release.ts').replace(LARGE_BUG.right, LARGE_BUG.wrong).split('\n')),
        newFile('src/registry.ts', source('src/registry.ts').split('\n')),
      ].join('\n'),
    },
  },
  ...REVIEW_CASES,
  {
    name: 'missing await',
    expect: 'Needs changes',
    // Any review of this change may say "await", so the answer has to say that it is missing.
    findings: [{ name: 'write is not awaited', fn: 'moveFile', file: 'src/files.ts', pattern: /(\bnot|n't|\bwithout|\bmissing|\bno|\badd|\bnever)\b[^.\n]{0,40}\bawait/i }],
    input: {
      repo: 'example/shop',
      title: 'Add moveFile helper',
      body: 'Moves a stored file.',
      diff: [
        newFile('src/files.ts', [
          "import type { Store } from './store.js';",
          '',
          '/** Copies the file, then removes the old one only once the copy is saved. Rejects when a step fails. */',
          'export async function moveFile(store: Store, from: string, to: string): Promise<void> {',
          '  const data = await store.read(from);',
          '  store.write(to, data);',
          '  await store.remove(from);',
          '}',
        ]),
        newFile('test/files.test.ts', [
          "import assert from 'node:assert/strict';",
          "import { test } from 'node:test';",
          "import { moveFile } from '../src/files.js';",
          "import { memoryStore } from './memory-store.js';",
          '',
          "test('moves a file', async () => {",
          "  const store = memoryStore({ a: 'one' });",
          "  await moveFile(store, 'a', 'b');",
          "  assert.deepEqual(store.files, { b: 'one' });",
          '});',
        ]),
      ].join('\n'),
    },
  },
  {
    name: 'clean change to a function',
    expect: 'Looks good',
    findings: [],
    input: {
      repo: 'example/shop',
      title: 'Keep the rollout share between 0 and 100',
      body: 'A share outside the range is now held to it, and a share that is not a number is refused. Both are intended.',
      diff: [
        'diff --git a/src/share.ts b/src/share.ts',
        '--- a/src/share.ts',
        '+++ b/src/share.ts',
        '@@ -1,2 +1,5 @@',
        '-/** The rollout share. */',
        '-export const share = (value: number): number => value;',
        '+/** The rollout share as a whole number from 0 to 100. Throws a RangeError when it is not a finite number. */',
        '+export function share(value: number): number {',
        "+  if (!Number.isFinite(value)) throw new RangeError('share must be a finite number');",
        '+  return Math.min(100, Math.max(0, Math.round(value)));',
        '+}',
        newFile('test/share.test.ts', [
          "import assert from 'node:assert/strict';",
          "import { test } from 'node:test';",
          "import { share } from '../src/share.js';",
          '',
          "test('rounds and holds the share to 0 to 100', () => {",
          '  for (const [given, want] of [[0, 0], [49.6, 50], [100, 100], [-5, 0], [150, 100]] as const) assert.equal(share(given), want);',
          '});',
          '',
          "test('refuses a share that is not a finite number', () => {",
          '  for (const bad of [NaN, Infinity, -Infinity]) assert.throws(() => share(bad), RangeError);',
          '});',
        ]),
      ].join('\n'),
    },
  },
  {
    name: 'clean migration',
    expect: 'Looks good',
    findings: [],
    input: {
      repo: 'example/shop',
      title: 'Add a note column to orders',
      body: 'First step. Nothing reads or writes it yet. The code that does comes in the next release.',
      diff: newFile('migrations/0007_order_note.sql', [
        '-- A free text note on an order. Nullable, so the version before this one keeps working.',
        'begin;',
        'alter table orders add column if not exists note text;',
        'commit;',
      ]),
    },
  },
  {
    name: 'clean change that follows the guide',
    expect: 'Looks good',
    findings: [],
    input: {
      repo: 'example/shop',
      title: 'Add isExpired helper',
      body: 'Says whether a voucher has run out.',
      guide,
      diff: [
        newFile('src/voucher.ts', [
          "import { clock } from './clock.js';",
          '',
          '/** True once the end time, in milliseconds since 1970, has passed. */',
          'export function isExpired(endsAt: number): boolean {',
          '  return clock.now() > endsAt;',
          '}',
        ]),
        newFile('test/voucher.test.ts', [
          "import assert from 'node:assert/strict';",
          "import { test } from 'node:test';",
          "import { freeze } from './freeze.js';",
          "import { isExpired } from '../src/voucher.js';",
          '',
          "test('compares the end time with now', () => {",
          '  freeze(1000);',
          '  assert.equal(isExpired(999), true);',
          '  assert.equal(isExpired(1000), false);',
          '  assert.equal(isExpired(1001), false);',
          '});',
        ]),
      ].join('\n'),
    },
  },
];

const INTRO = SYSTEM.split('\n')[0]!;

/** The prompt in use for a few hours on 26 December 2026. It raised an alarm on every clean change. */
const EVERY_FUNCTION = `${INTRO}

Review the diff as a careful second reader. Go through every changed function and do not stop at the first bug. Check that the code does what its own comment or name says. Try edge inputs such as an empty list, zero, null, the first and last item, and the error path. Report all the bugs you find. Also report security problems, data loss, broken backwards compatibility, missing tests for changed behaviour, and anything that would make a rollback to last unsafe (for example a migration that last cannot read). Skip style nits.

Write in plain British English. Start with one line: "Looks good" or "Needs changes". Then list every finding, most serious first, each with the file and line and a concrete fix. If there is nothing worth raising, say so in one line.`;

/** Asks for proof before a finding is reported. */
const STRICT = `${INTRO}

Review the diff as a careful second reader. First go through every changed function without writing anything. Check that the code does what its own comment, name and description say, for ordinary input and for edge inputs such as an empty list, zero, the first and last item, and the error path. Look for security problems, data loss, broken backwards compatibility and anything that would make a rollback to last unsafe (for example a migration that last cannot read).

Then test each problem before you report it. Follow one real input through the changed lines to a wrong result. Drop the problem when you cannot, when the code already handles it, when the types or checks do not allow that input, or when the description says the change is intended. Drop style, taste, and code you cannot see. Many changes have nothing wrong, and then "Looks good" is the right answer. A made up problem is worse than none.

Write in plain British English. Start with one line: "Looks good" or "Needs changes". After "Looks good", stop. After "Needs changes", list every problem that is left, most serious first, each with the file and line, the input that goes wrong, what happens, and a concrete fix.`;

/** Second call, given the first answer. It may only take findings away. */
const CHECK = `${INTRO}

A first reader wrote the review at the end of this message. That reader often reports problems that are not there. Check each point against the diff. Keep a point only when the changed lines prove it: a real input gives a wrong result, data can be lost, a rule in the team's guide is broken, or a rollback to last would fail. Take out a point when the code already does what it asks for, when it misreads the code, when it is about code you cannot see, or when it only asks for more tests or another style. Do not add new points.

Answer with the corrected review only. Start with one line: "Looks good" when no point is left, or "Needs changes". After "Needs changes", list the points that are left, each with the file and line and a concrete fix.`;

const checkPrompt = (prompt: string, review: string): string => `${prompt}\n\nThe first reader's review:\n${review}`;

interface Variant {
  model: string;
  system: string;
  /** Asked to check an answer of "Needs changes", with the same model. */
  check?: string;
  /** Neurons per million tokens, from Cloudflare's price list. */
  rates: readonly [input: number, output: number];
  extra?: Record<string, unknown>;
}

const GLM = { model: WORKERS_AI_MODEL, rates: [5_500, 36_400] } as const;
const quiet = { chat_template_kwargs: { enable_thinking: false } };

export const VARIANTS: Readonly<Record<string, Variant>> = {
  now: { ...GLM, system: SYSTEM, extra: quiet },
  'now-checked': { ...GLM, system: SYSTEM, check: CHECK, extra: quiet },
  'every-function': { ...GLM, system: EVERY_FUNCTION, extra: quiet },
  strict: { ...GLM, system: STRICT, extra: quiet },
  'strict-cool': { ...GLM, system: STRICT, extra: { ...quiet, temperature: 0.2 } },
  'strict-thinking': { ...GLM, system: STRICT, extra: { chat_template_kwargs: { enable_thinking: true } } },
  gemma: { model: '@cf/google/gemma-4-26b-a4b-it', rates: [9_091, 27_273], system: STRICT },
  'gpt-oss-20b': { model: '@cf/openai/gpt-oss-20b', rates: [18_182, 27_273], system: STRICT },
  'gpt-oss-120b-low': { model: '@cf/openai/gpt-oss-120b', rates: [31_818, 68_182], system: STRICT, extra: { reasoning_effort: 'low' } },
  'gpt-oss-120b': { model: '@cf/openai/gpt-oss-120b', rates: [31_818, 68_182], system: STRICT },
};

interface Answer {
  text: string;
  tokensIn: number;
  tokensOut: number;
}

/** Models on Workers AI answer in the chat, the responses or the older plain shape. */
export function readAnswer(raw: any): Answer {
  const parts = Array.isArray(raw?.output) ? raw.output.filter((o: any) => o?.type === 'message').flatMap((o: any) => o.content ?? []) : [];
  const text = raw?.choices?.[0]?.message?.content ?? raw?.response ?? parts.map((p: any) => p?.text ?? '').join('');
  const tokensIn = raw?.usage?.prompt_tokens ?? raw?.usage?.input_tokens;
  const tokensOut = raw?.usage?.completion_tokens ?? raw?.usage?.output_tokens;
  if (typeof tokensIn !== 'number' || typeof tokensOut !== 'number') throw new Error('The answer carried no token counts.');
  return { text: typeof text === 'string' ? text.trim() : '', tokensIn, tokensOut };
}

interface Score {
  calls: number;
  found: number;
  planted: number;
  alarms: number;
  clean: number;
  failed: number;
  neurons: number;
  seconds: number[];
}

const cost = (v: Variant, tokensIn: number, tokensOut: number): number => (tokensIn * v.rates[0] + tokensOut * v.rates[1]) / 1_000_000;

// A token is at least one byte, and 300 covers what the model's template adds.
const mostFor = (v: Variant, text: string, extraTokens = 0): number => cost(v, Buffer.byteLength(text) + 300 + extraTokens, MAX_TOKENS);

/** The most one case can cost, with the check when the variant has one. */
const most = (v: Variant, prompt: string): number =>
  mostFor(v, v.system + prompt) + (v.check ? mostFor(v, v.check + checkPrompt(prompt, ''), MAX_TOKENS) : 0);

export async function compare(binding: WorkersAiBinding, names: readonly string[], runs: number, budget = MAX_NEURONS): Promise<string> {
  const unknown = names.filter((n) => !Object.hasOwn(VARIANTS, n));
  if (names.length === 0 || unknown.length > 0) throw new Error(`Pick from ${Object.keys(VARIANTS).join(', ')}.`);
  if (!Number.isInteger(runs) || runs < 1 || runs > MAX_RUNS) throw new Error(`Runs must be 1 to ${MAX_RUNS}.`);
  const scores = new Map<string, Score>(
    names.map((n) => [n, { calls: 0, found: 0, planted: 0, alarms: 0, clean: 0, failed: 0, neurons: 0, seconds: [] }]),
  );
  const log: string[] = [];
  // What was spent, counting a call that gave no token counts at the most it could cost.
  let spent = 0;
  let stopped = '';
  rounds: for (let run = 1; run <= runs; run++) {
    for (const item of COMPARE_CASES) {
      const prompt = reviewPrompt(item.input);
      if (spent + names.reduce((sum, n) => sum + most(VARIANTS[n]!, prompt), 0) > budget) {
        stopped = `Stopped in run ${run} at "${item.name}": the next round could pass ${budget} neurons.`;
        break rounds;
      }
      // Every variant sees the same case at the same time, so a stop leaves them even.
      await Promise.all(
        names.map(async (name) => {
          const v = VARIANTS[name]!;
          const score = scores.get(name)!;
          const started = Date.now();
          // A call that gave no token counts stays at the most it could cost.
          let units = most(v, prompt);
          let verdict: ReviewCase['expect'] | 'failed' = 'failed';
          let text = '';
          let draft = '';
          score.calls++;
          try {
            const ask = async (system: string, content: string): Promise<Answer> =>
              readAnswer(
                await binding.run(v.model, {
                  messages: [
                    { role: 'system', content: system },
                    { role: 'user', content },
                  ],
                  max_completion_tokens: MAX_TOKENS,
                  max_tokens: MAX_TOKENS,
                  ...v.extra,
                }),
              );
            const answer = await ask(v.system, prompt);
            let used = cost(v, answer.tokensIn, answer.tokensOut);
            text = answer.text;
            verdict = verdictOf(text) || 'failed';
            if (v.check && verdict === 'Needs changes') {
              verdict = 'failed';
              const checked = await ask(v.check, checkPrompt(prompt, answer.text));
              used += cost(v, checked.tokensIn, checked.tokensOut);
              draft = `\n\nBefore the check:\n${text}`;
              text = checked.text;
              verdict = verdictOf(text) || 'failed';
            }
            units = used;
          } catch (error) {
            text = error instanceof Error ? error.message : 'unknown error';
          }
          const seconds = (Date.now() - started) / 1000;
          spent += units;
          score.neurons += units;
          score.seconds.push(seconds);
          if (verdict === 'failed') score.failed++;
          const found = verdict === 'Needs changes' ? item.findings.filter((f) => namesFinding(text, f)).length : 0;
          score.planted += item.findings.length;
          score.found += found;
          if (item.expect === 'Looks good') {
            score.clean++;
            if (verdict === 'Needs changes') score.alarms++;
          }
          const result = item.expect === 'Looks good' ? verdict : `${verdict}, ${found} of ${item.findings.length} bugs`;
          log.push(`--- ${name}, run ${run}, ${item.name}: ${result} (${units.toFixed(0)} neurons, ${seconds.toFixed(1)} s)\n${text}${draft}`);
        }),
      );
    }
  }
  const table = [...scores].map(([name, s]) => {
    const slow = s.seconds.filter((x) => x * 1000 > FREE_TIMEOUT_MS).length;
    const mean = (n: number) => (s.calls ? n / s.calls : 0);
    return `| ${name} | ${s.found} of ${s.planted} | ${s.alarms} of ${s.clean} | ${s.failed} | ${mean(s.neurons).toFixed(0)} | ${mean(s.seconds.reduce((a, b) => a + b, 0)).toFixed(1)} | ${Math.max(0, ...s.seconds).toFixed(1)} | ${slow} |`;
  });
  return [
    ...log,
    '',
    '| Variant | Bugs found | False alarms on clean code | Failed | Neurons a call | Mean seconds | Slowest | Over the time limit |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...table,
    '',
    `${Math.round(spent)} neurons in all.${stopped ? ` ${stopped}` : ''}`,
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  const [names = 'now,now-checked', runs = '3'] = process.argv.slice(2);
  // A slow answer is still counted, and reported as over the limit. A stuck one ends the call.
  const patient: typeof fetch = (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(60_000) });
  const work =
    account && token
      ? compare(restBinding(account, token, patient), names.split(',').map((n) => n.trim()).filter(Boolean), Number(runs))
      : Promise.reject(new Error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.'));
  work.then(console.log).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
