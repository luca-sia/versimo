/**
 * Release alerts to a Slack incoming webhook. Only hooks.slack.com is accepted,
 * so the Worker cannot be pointed anywhere else.
 */

const WEBHOOK = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/;
const TIMEOUT_MS = 5000;

export const isSlackWebhook = (v: unknown): v is string => typeof v === 'string' && v.length <= 300 && WEBHOOK.test(v);

/** Slack reads <...> as a mention or a link, so names are escaped as its docs ask. */
export const slackText = (v: string) => v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export async function postSlack(url: string, text: string, doFetch: typeof fetch): Promise<void> {
  const res = await doFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`slack-${res.status}`);
}
