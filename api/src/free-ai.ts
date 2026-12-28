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

export interface WorkersModel {
  id: string;
  /** Neurons per million tokens, from Cloudflare's price list. */
  rates: readonly [input: number, output: number];
  extra?: Record<string, unknown>;
}

/**
 * Reviews. Found more bugs than GLM with fewer false alarms in ai-compare, at a much higher cost in neurons.
 * With its usual thinking it spent the whole answer on a change of ordinary size, and took 59 seconds.
 */
export const REVIEW_MODEL: WorkersModel = {
  id: '@cf/openai/gpt-oss-120b',
  rates: [31_818, 68_182],
  extra: { reasoning_effort: 'low' },
};
/** Patch drafts, which can be too long for the slower model to finish in time. */
export const PATCH_MODEL: WorkersModel = {
  id: '@cf/zai-org/glm-4.7-flash',
  rates: [5_500, 36_400],
  extra: { chat_template_kwargs: { enable_thinking: false } },
};

/** The text of an answer. Models on Workers AI use the chat, the responses or the older plain shape. */
export function answerText(raw: any): string {
  const parts = Array.isArray(raw?.output) ? raw.output.filter((o: any) => o?.type === 'message').flatMap((o: any) => o.content ?? []) : [];
  const text = raw?.choices?.[0]?.message?.content ?? raw?.response ?? parts.map((p: any) => p?.text ?? '').join('');
  return typeof text === 'string' ? text.trim() : '';
}

export function workersAi(ai: WorkersAiBinding, timeoutMs = FREE_TIMEOUT_MS, model = REVIEW_MODEL): FreeModel {
  return {
    units: (inputTokens, outputTokens) => Math.ceil((inputTokens * model.rates[0] + outputTokens * model.rates[1]) / 1_000_000),
    async run({ system, prompt, maxTokens, timeoutMs: left = timeoutMs }) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new FreeTimeout()), Math.min(timeoutMs, left));
      });
      try {
        const answer = (await Promise.race([
          ai.run(model.id, {
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: prompt },
            ],
            max_completion_tokens: maxTokens,
            max_tokens: maxTokens,
            ...model.extra,
          }),
          late,
        ])) as {
          choices?: { finish_reason?: unknown }[];
          status?: unknown;
          usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; input_tokens?: unknown; output_tokens?: unknown };
        };
        const count = (n: unknown) => (typeof n === 'number' && n >= 0 ? n : undefined);
        const text = answerText(answer);
        const cutOff = answer?.choices?.[0]?.finish_reason === 'length' || answer?.status === 'incomplete';
        // All thinking and no answer counts as a failure, so the backup is tried or the credit goes back.
        if (!text) throw new Error('Workers AI gave no answer');
        return {
          text,
          cutOff,
          inputTokens: count(answer?.usage?.prompt_tokens ?? answer?.usage?.input_tokens),
          outputTokens: count(answer?.usage?.completion_tokens ?? answer?.usage?.output_tokens),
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
