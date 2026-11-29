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

/** What a patch draft may read: the diff that broke the module and the changed files at the failed version. */
export const MAX_PATCH_INPUT_CHARS = 200_000;
/** At most this many files may change in one patch draft, to keep it a patch. */
export const MAX_PATCH_FILES = 5;

export interface PatchInput {
  repo: string;
  module: string;
  /** The version that failed and was rolled back. */
  failed: string;
  /** The version traffic went back to. */
  good: string;
  /** What went wrong, from the rollback or the person. */
  note: string;
  /** The diff from good to failed. */
  diff: string;
  /** Changed files as they are at the failed version. */
  files: { path: string; content: string }[];
}

export type PatchResult =
  | { kind: 'patch'; summary: string; files: { path: string; content: string }[] }
  | { kind: 'none'; reason: string }
  | { kind: 'too-big' }
  | { kind: 'refused' };

const PATCH_SYSTEM = `You write semver patch fixes for modules shipped with Versimo. A module's new version failed in production and traffic went back to the last good version. You get the diff from the good version to the failed one, the changed files at the failed version, and what went wrong.

Write the smallest fix that keeps the intent of the change and removes the failure. Do not refactor, rename or add features. Change at most ${MAX_PATCH_FILES} files, and only files you were given. Return each changed file in full.

If you cannot find a safe fix from what you were given, return no files and say why in the summary. A wrong fix is worse than none.

The summary is one plain British English sentence that will be the pull request title after the version.`;

const PATCH_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
  },
  required: ['summary', 'files'],
  additionalProperties: false,
};

/** The next patch version: 2.4.0 gives 2.4.1. Pre-release parts are dropped. */
export function nextPatch(version: string): string {
  const [major, minor, patch] = version.split(/[-+]/)[0]!.split('.').map(Number) as [number, number, number];
  return `${major}.${minor}.${patch + 1}`;
}

export async function draftPatch(link: AiLink, input: PatchInput, doFetch: typeof fetch): Promise<PatchResult> {
  const size = input.diff.length + input.files.reduce((n, f) => n + f.content.length, 0);
  if (size > MAX_PATCH_INPUT_CHARS) return { kind: 'too-big' };
  const q = QUALITIES[link.quality];
  const client = new Anthropic({ apiKey: link.apiKey, baseURL: BASE_URL, fetch: doFetch });
  const files = input.files.map((f) => `=== ${f.path} ===\n${f.content}`).join('\n\n');
  const prompt = `Repository: ${input.repo}\nModule: ${input.module}\nFailed version: ${input.failed}\nRolled back to: ${input.good}\nWhat went wrong: ${input.note}\n\nDiff from ${input.good} to ${input.failed}:\n${input.diff}\n\nChanged files at ${input.failed}:\n${files}`;
  const message = await client.beta.messages.create({
    model: q.model,
    max_tokens: 16000,
    system: PATCH_SYSTEM,
    output_config: { effort: q.effort, format: { type: 'json_schema', schema: PATCH_SCHEMA } },
    ...(link.quality === 'fast' ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }),
    messages: [{ role: 'user', content: prompt }],
  });
  if (message.stop_reason === 'refusal') return { kind: 'refused' };
  if (message.stop_reason === 'max_tokens') return { kind: 'none', reason: 'The fix was too long for one patch.' };
  const text = message.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  let parsed: { summary?: unknown; files?: unknown };
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'none', reason: 'The model did not return a readable fix.' };
  }
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 200) : '';
  const allowed = new Set(input.files.map((f) => f.path));
  const out = Array.isArray(parsed.files)
    ? parsed.files.filter(
        (f): f is { path: string; content: string } =>
          typeof f?.path === 'string' && typeof f?.content === 'string' && allowed.has(f.path),
      )
    : [];
  // Only files it was shown, and few of them, or the draft is dropped.
  if (Array.isArray(parsed.files) && out.length !== parsed.files.length) {
    return { kind: 'none', reason: 'The fix touched files it was not shown.' };
  }
  if (out.length === 0) return { kind: 'none', reason: summary || 'No safe fix was found.' };
  if (out.length > MAX_PATCH_FILES) return { kind: 'none', reason: `The fix changed more than ${MAX_PATCH_FILES} files.` };
  return { kind: 'patch', summary: summary || 'Fix the failure', files: out };
}
