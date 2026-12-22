/**
 * One real call to the free model, through the same code as a review, on a made up change.
 *
 *   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... npm run ai-check
 */
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { workersAi, type WorkersAiBinding } from '../src/free-ai.js';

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

export async function check(binding: WorkersAiBinding): Promise<string> {
  const model = workersAi(binding);
  const answer = await model.run({
    system: 'You review a code change. Name the bug in one sentence.',
    prompt: 'function add(a, b) {\n-  return a + b;\n+  return a - b;\n}',
    maxTokens: 500,
  });
  if (!answer.text) throw new Error('The answer was cut off before any text.');
  if (answer.inputTokens === undefined || answer.outputTokens === undefined) throw new Error('The answer carried no token counts.');
  return `${answer.text}\n\n${answer.inputTokens} tokens in, ${answer.outputTokens} out, ${model.units(answer.inputTokens, answer.outputTokens)} neurons`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  const run = account && token ? check(restBinding(account, token, fetch)) : Promise.reject(new Error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.'));
  run.then(console.log).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
