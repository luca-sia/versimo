/**
 * The model behind the free plan. Anything with this shape can serve it, so the provider can be swapped.
 * Cloudflare Workers AI meters in neurons and does not train on or keep prompts. OpenRouter is the
 * backup: free models only, on endpoints with zero data retention.
 */
export interface FreeRequest {
  system: string;
  prompt: string;
  maxTokens: number;
  /** What is left of the job's time. The shorter of this and the model's own limit applies. */
  timeoutMs?: number;
}

export interface FreeAnswer {
  text: string;
  /** True when the answer stopped at the token limit. */
  cutOff: boolean;
  /** Absent when the provider did not say. */
  inputTokens?: number;
  outputTokens?: number;
}

export interface FreeModel {
  run(request: FreeRequest): Promise<FreeAnswer>;
  /** What a call of this size costs, in the unit the daily cap counts. */
  units(inputTokens: number, outputTokens: number): number;
}

/** The part of the Workers AI binding that is used. */
export interface WorkersAiBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export class FreeTimeout extends Error {
  override name = 'FreeTimeout';
}

/** Ends inside the 30 seconds a Worker has for work after its answer. */
export const FREE_TIMEOUT_MS = 22_000;
/** Neurons a day that come free, shared by the whole Cloudflare account. The cap is never set above it. */
export const FREE_NEURONS_PER_DAY = 10_000;

export const WORKERS_AI_MODEL = '@cf/zai-org/glm-4.7-flash';
/** Neurons per million tokens for that model. */
const INPUT_RATE = 5_500;
const OUTPUT_RATE = 36_400;

export function workersAi(ai: WorkersAiBinding, timeoutMs = FREE_TIMEOUT_MS): FreeModel {
  return {
    units: (inputTokens, outputTokens) => Math.ceil((inputTokens * INPUT_RATE + outputTokens * OUTPUT_RATE) / 1_000_000),
    async run({ system, prompt, maxTokens, timeoutMs: left = timeoutMs }) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new FreeTimeout()), Math.min(timeoutMs, left));
      });
      try {
        const answer = (await Promise.race([
          ai.run(WORKERS_AI_MODEL, {
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: prompt },
            ],
            max_completion_tokens: maxTokens,
            chat_template_kwargs: { enable_thinking: false },
          }),
          late,
        ])) as {
          choices?: { message?: { content?: unknown }; finish_reason?: unknown }[];
          usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
        };
        const choice = answer?.choices?.[0];
        const count = (n: unknown) => (typeof n === 'number' && n >= 0 ? n : undefined);
        const text = typeof choice?.message?.content === 'string' ? choice.message.content.trim() : '';
        const cutOff = choice?.finish_reason === 'length';
        if (!text && !cutOff) throw new Error('Workers AI gave no answer');
        return {
          text,
          cutOff,
          inputTokens: count(answer?.usage?.prompt_tokens),
          outputTokens: count(answer?.usage?.completion_tokens),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
/** OpenRouter's router over its free models. */
export const OPENROUTER_MODEL = 'openrouter/free';

export function openRouter(apiKey: string, doFetch: typeof fetch): FreeModel {
  return {
    units: () => 0,
    async run({ system, prompt, maxTokens, timeoutMs = FREE_TIMEOUT_MS }) {
      const res = await doFetch(OPENROUTER_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: OPENROUTER_MODEL,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: prompt },
          ],
          max_tokens: maxTokens,
          // No endpoint that keeps or collects prompts, and none that charges. With none left, the call fails.
          provider: { zdr: true, data_collection: 'deny', max_price: { prompt: 0, completion: 0, request: 0 } },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`OpenRouter answered ${res.status}`);
      const answer = (await res.json()) as {
        choices?: { message?: { content?: unknown }; finish_reason?: unknown; error?: unknown }[];
      };
      const choice = answer?.choices?.[0];
      const text = typeof choice?.message?.content === 'string' ? choice.message.content.trim() : '';
      if (!text || choice?.error || choice?.finish_reason === 'error') throw new Error('OpenRouter gave no answer');
      return { text, cutOff: choice?.finish_reason === 'length' };
    },
  };
}
