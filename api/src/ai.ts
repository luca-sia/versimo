import Anthropic from '@anthropic-ai/sdk';

/**
 * AI review on the customer's own Anthropic key (V5). The person picks the quality.
 * Credits are shown for each quality so the picker matches the plans, but with
 * their own key nothing is charged by Versimo: Anthropic bills their key.
 */
export const QUALITIES = {
  fast: { model: 'claude-haiku-5-5', effort: 'low', credits: 1 },
  balanced: { model: 'claude-sonnet-5-5', effort: 'medium', credits: 4 },
  best: { model: 'claude-opus-5-5', effort: 'high', credits: 15 },
} as const;

export type Quality = keyof typeof QUALITIES;
export const isQuality = (value: unknown): value is Quality => typeof value === 'string' && Object.hasOwn(QUALITIES, value);

/** Customer keys always go to Anthropic itself, whatever the environment says. */
const BASE_URL = 'https://api.anthropic.com';

/** About 100k tokens. A bigger diff gets a short note instead of a review, so nothing is cut silently. */
export const MAX_DIFF_CHARS = 400_000;

export interface AiLink {
  quality: Quality;
  apiKey: string;
}

export interface ReviewInput {
  repo: string;
  title: string;
  body: string;
  diff: string;
}

export type ReviewResult = { kind: 'review'; text: string; model: string } | { kind: 'too-big' } | { kind: 'refused' };

const SYSTEM = `You review pull requests for a team that ships with Versimo: every module has a last, current and next version, next goes to a share of users behind a flag, and a failing current rolls back to last on its own. Fixes ship as semver patches.

Review the diff as a careful second reader. Report only what matters: bugs, security problems, data loss, broken backwards compatibility, missing tests for changed behaviour, and anything that would make a rollback to last unsafe (for example a migration that last cannot read). Skip style nits.

Write in plain British English. Start with one line: "Looks good" or "Needs changes". Then a short list, most serious first, each with the file and line and a concrete fix. If there is nothing worth raising, say so in one line.`;

/** True when Anthropic accepts the key. Listing models costs nothing. */
export async function checkAnthropicKey(apiKey: string, doFetch: typeof fetch): Promise<boolean> {
  const client = new Anthropic({ apiKey, baseURL: BASE_URL, fetch: doFetch, maxRetries: 0 });
  try {
    await client.models.list({ limit: 1 });
    return true;
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) return false;
    throw error;
  }
}

export async function reviewPullRequest(link: AiLink, input: ReviewInput, doFetch: typeof fetch): Promise<ReviewResult> {
  if (input.diff.length > MAX_DIFF_CHARS) return { kind: 'too-big' };
  const q = QUALITIES[link.quality];
  const client = new Anthropic({ apiKey: link.apiKey, baseURL: BASE_URL, fetch: doFetch });
  const prompt = `Repository: ${input.repo}\nTitle: ${input.title}\n\nDescription:\n${input.body || '(none)'}\n\nDiff:\n${input.diff}`;
  const message = await client.beta.messages.create({
    model: q.model,
    max_tokens: 16000,
    system: SYSTEM,
    output_config: { effort: q.effort },
    // Sonnet and Opus can hand a declined request to another model in the same call.
    ...(link.quality === 'fast' ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }),
    messages: [{ role: 'user', content: prompt }],
  });
  if (message.stop_reason === 'refusal') return { kind: 'refused' };
  const text = message.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('')
    .trim();
  return text ? { kind: 'review', text, model: message.model } : { kind: 'refused' };
}

/** The comment Versimo posts on the pull request. */
export function reviewComment(result: ReviewResult, quality: Quality): string {
  const footer = `\n\n<sub>Versimo AI review, ${quality} quality, on your own Anthropic key.</sub>`;
  if (result.kind === 'too-big') {
    return `This change is too big for one AI review (over ${MAX_DIFF_CHARS.toLocaleString('en-GB')} characters of diff). Split it, or ask for a human review.${footer}`;
  }
  if (result.kind === 'refused') return `The AI review could not be written for this change.${footer}`;
  return `${result.text}${footer}`;
}
