import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { COMPARE_CASES, compare, LARGE_BUG, MAX_NEURONS, readAnswer, VARIANTS } from '../scripts/ai-compare.js';
import { reviewPrompt } from '../src/ai.js';
import { FREE_NEURONS_PER_DAY } from '../src/free-ai.js';

const usage = { prompt_tokens: 500, completion_tokens: 200 };

/** Answers each case from its prompt and counts the calls. */
function fake(reply: (prompt: string, model: string) => string) {
  const calls: { model: string; input: any }[] = [];
  return {
    calls,
    run: async (model: string, input: Record<string, unknown>) => {
      calls.push({ model, input });
      return { choices: [{ message: { content: reply((input as any).messages[1].content, model) } }], usage };
    },
  };
}
const byPrompt = new Map(COMPARE_CASES.map((c) => [reviewPrompt(c.input), c]));
const ideal = (prompt: string): string => {
  const item = byPrompt.get(prompt)!;
  const bugs = [
    '- src/release.ts:173 keepLast is the old last, not the old current',
    '- src/average.ts:5 divides by zero on an empty list',
    '- src/reports.ts:4 slicePage has the wrong offset',
    '- src/reports.ts:14 doneRatio divides by zero on an empty list',
    '- src/voucher.ts:3 should use clock.now()',
    '- src/files.ts:6 the write is not awaited',
  ];
  return item.expect === 'Looks good' ? 'Looks good' : ['Needs changes', ...bugs].join('\n');
};

describe('comparing review prompts', () => {
  it('has clean cases as well as broken ones, and stays inside the free neurons with the app at its cap', () => {
    assert.equal(COMPARE_CASES.length, 9);
    assert.equal(COMPARE_CASES.filter((c) => c.expect === 'Looks good').length, 4);
    assert.equal(byPrompt.size, 9);
    assert.ok(MAX_NEURONS + 8_000 <= FREE_NEURONS_PER_DAY);
  });

  it('starts with a change of ordinary size that holds one bug, and has room for two variants of the dearest model', async () => {
    const [large] = COMPARE_CASES;
    assert.ok(large!.input.diff.length > 15_000 && large!.input.diff.length < 25_000);
    assert.ok(large!.input.diff.includes(`+      ${LARGE_BUG.wrong}`));
    assert.ok(!large!.input.diff.includes(LARGE_BUG.right));
    const ai = fake(ideal);
    const report = await compare(ai, ['gpt-oss-120b', 'gpt-oss-120b-low'], 1);
    assert.equal(ai.calls.length, 18);
    assert.doesNotMatch(report, /Stopped/);
    assert.deepEqual(ai.calls.slice(0, 2).map((c) => c.input.reasoning_effort), [undefined, 'low']);
  });

  it('counts bugs found and false alarms apart', async () => {
    const good = await compare(fake(ideal), ['now'], 2);
    assert.match(good, /\| now \| 12 of 12 \| 0 of 8 \| 0 \|/);
    const alarmist = await compare(fake(() => 'Needs changes\n- add more tests'), ['now'], 1);
    assert.match(alarmist, /\| now \| 0 of 6 \| 4 of 4 \| 0 \|/);
    const blind = await compare(fake(() => '**Looks good**'), ['now'], 1);
    assert.match(blind, /\| now \| 0 of 6 \| 0 of 4 \| 0 \|/);
    const lost = await compare(fake(() => 'I think it is fine'), ['now'], 1);
    assert.match(lost, /\| now \| 0 of 6 \| 0 of 4 \| 9 \|/);
  });

  it('does not join indented sibling points into one finding', async () => {
    const split = fake(
      () => 'Needs changes\n  - src/average.ts:5 the division needs a guard\n  - test/average.test.ts:5 add a test for the empty list',
    );
    const report = await compare(split, ['now'], 1);
    assert.match(report, /\| now \| 0 of 6 \| 4 of 4 \| 0 \|/);
  });

  it('sends every variant the same change, each with its own prompt and model', async () => {
    const ai = fake(ideal);
    await compare(ai, ['every-function', 'strict', 'gpt-oss-20b'], 1);
    assert.equal(ai.calls.length, 27);
    const first = ai.calls.slice(0, 3);
    assert.equal(new Set(first.map((c) => c.input.messages[1].content)).size, 1);
    assert.deepEqual(first.map((c) => c.input.messages[0].content), ['every-function', 'strict', 'gpt-oss-20b'].map((n) => VARIANTS[n]!.system));
    assert.deepEqual(first.map((c) => c.model), ['every-function', 'strict', 'gpt-oss-20b'].map((n) => VARIANTS[n]!.model));
  });

  it('needs the answer to say that the await is missing', () => {
    const [finding] = COMPARE_CASES.find((c) => c.name === 'missing await')!.findings;
    for (const text of ['does not await the `store.write` call', "isn't awaited", 'without awaiting `store.write`', 'Add `await store.write(to, data)`']) assert.match(text, finding!.pattern);
    for (const text of ['a crash before `await store.remove(from)` runs', 'assert.equal(await store.read(b), one)', 'now `await store.remove(from)` fails']) assert.doesNotMatch(text, finding!.pattern);
  });

  it('checks a review that asks for changes in a second call, and counts both', async () => {
    const calls: any[] = [];
    const replies = (second: string) => ({
      run: async (_model: string, input: any) => {
        calls.push(input);
        const checking = input.messages[1].content.includes("The first reader's review:");
        return { choices: [{ message: { content: checking ? second : 'Needs changes\n- made up point' } }], usage };
      },
    });
    const cleared = await compare(replies('Looks good'), ['now-checked'], 1);
    assert.equal(calls.length, 18);
    assert.equal(calls[1].messages[0].content, VARIANTS['now-checked']!.check);
    assert.ok(calls[1].messages[1].content.startsWith(calls[0].messages[1].content));
    assert.ok(calls[1].messages[1].content.endsWith('- made up point'));
    // 500 tokens in and 200 out cost 10.03 neurons, twice for each case.
    assert.match(cleared, /\| now-checked \| 0 of 6 \| 0 of 4 \| 0 \| 20 \|/);
    assert.match(cleared, /Looks good\n\nBefore the check:\nNeeds changes\n- made up point/);

    calls.length = 0;
    const passed = await compare(fake(() => 'Looks good'), ['now-checked'], 1);
    assert.match(passed, /\| now-checked \| 0 of 6 \| 0 of 4 \| 0 \| 10 \|/);
    const lost = await compare(replies('I am not sure'), ['now-checked'], 1);
    assert.match(lost, /\| now-checked \| 0 of 6 \| 0 of 4 \| 9 \|/);
  });

  it('stops before it could pass the budget, counting a failed call at the most it could cost', async () => {
    const ai = fake(ideal);
    const report = await compare(ai, ['now'], 5, 300);
    assert.match(report, /Stopped in run/);
    assert.ok(ai.calls.length > 0 && ai.calls.length < 40);
    let failing = 0;
    const broken = { run: async () => { failing++; throw new Error('Cloudflare answered 500'); } };
    const down = await compare(broken, ['now'], 5, 400);
    assert.equal(failing, 2);
    assert.match(down, /Cloudflare answered 500/);
  });

  it('reads the chat, responses and plain answer shapes, and refuses one with no counts', () => {
    const want = { text: 'Looks good', tokensIn: 500, tokensOut: 200 };
    assert.deepEqual(readAnswer({ choices: [{ message: { content: 'Looks good ' } }], usage }), want);
    assert.deepEqual(readAnswer({ response: 'Looks good', usage }), want);
    const output = [{ type: 'reasoning', content: [{ text: 'hm' }] }, { type: 'message', content: [{ text: 'Looks good' }] }];
    assert.deepEqual(readAnswer({ output, usage: { input_tokens: 500, output_tokens: 200 } }), want);
    assert.throws(() => readAnswer({ response: 'Looks good' }), /token counts/);
  });

  it('refuses an unknown variant or too many runs', async () => {
    await assert.rejects(compare(fake(ideal), ['nope'], 1), /Pick from/);
    await assert.rejects(compare(fake(ideal), [], 1), /Pick from/);
    for (const runs of [0, 6, 1.5, NaN]) await assert.rejects(compare(fake(ideal), ['now'], runs), /Runs must be/);
  });
});
