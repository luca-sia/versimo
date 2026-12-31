import type { IssueReport } from './issue-reports.js';
import type { Store } from './store.js';

/** Where saved issue reports are sent: Lucaversia's issue chat intake. */
export interface IssueForward {
  url: string;
  /** A Lucaversia device token that may write issue reports. */
  token: string;
  /** The Cloudflare Access service token that gets past the login in front of Lucaversia. */
  access?: { clientId: string; clientSecret: string };
}

export interface IssueForwardRules {
  /** The most reports sent on within any 24 hours. Lucaversia holds 500 for all apps and opens a ticket for each. */
  perDay: number;
  /** A report that failed this many times is left in the table. */
  maxTries: number;
  /** Older reports are not sent. */
  maxAgeDays: number;
  /** How long a report being sent, or one that failed, waits before it can be tried again. */
  retrySeconds: number;
}

export type ClaimedIssueReport = IssueReport & { id: string };

export const ISSUE_CHAT_INTAKE = 'https://lucaversia.dev/api/issue-reports/chat';
export const ISSUE_FORWARD_RULES: IssueForwardRules = { perDay: 10, maxTries: 20, maxAgeDays: 7, retrySeconds: 600 };

/** Few and short, because a Worker is stopped soon after it has answered. */
const BATCH = 3;
const TIMEOUT_MS = 8_000;
/** Answers that the same report will always get, so it is not tried again. */
const REFUSED = new Set([400, 413]);

/**
 * Posts one report. `refused` means the same report would always be refused. Anything else that is not success
 * throws, as the other end cannot take reports now.
 */
export async function postIssueReport(to: IssueForward, report: IssueReport, send: typeof fetch): Promise<'sent' | 'refused'> {
  const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${to.token}` };
  if (to.access) {
    headers['cf-access-client-id'] = to.access.clientId;
    headers['cf-access-client-secret'] = to.access.clientSecret;
  }
  const { app, client, page, message } = report;
  // A redirect is the Access login page, not an answer, so it is never followed.
  const response = await send(to.url, {
    method: 'POST',
    redirect: 'manual',
    headers,
    body: JSON.stringify({ app, client, page, message }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  await response.body?.cancel();
  if (response.ok) return 'sent';
  if (REFUSED.has(response.status)) return 'refused';
  // The log keeps only an error's name, so the status goes there: a wrong token must be easy to spot.
  const failed = new Error('issue forward failed');
  failed.name = `IssueForward${response.status}`;
  throw failed;
}

/** Sends waiting reports, oldest first, and stops at the first sign that the other end cannot take them. */
export async function forwardIssueReports(store: Store, to: IssueForward, send: typeof fetch): Promise<void> {
  for (let i = 0; i < BATCH; i += 1) {
    const claimed = await store.claimIssueReport(ISSUE_FORWARD_RULES);
    if (!claimed) return;
    await store.settleIssueReport(claimed.id, await postIssueReport(to, claimed, send));
  }
}
