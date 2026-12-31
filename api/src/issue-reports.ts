import { HttpError } from './http.js';

/** What the issue chat on versimo.dev sends, checked. */
export interface IssueReport {
  app: string;
  client: string | null;
  page: string;
  message: string;
}

export interface IssueReportLimits {
  /** The most reports one sender may leave within `senderSeconds`. */
  perSender: number;
  senderSeconds: number;
  /** The most reports from everybody together within any 24 hours. */
  perDay: number;
  /** Reports older than this many days are deleted when the next one is saved. */
  keepDays: number;
  /** How long a sender's hash is kept, to count how many of their reports may be sent on. */
  keepSenderSeconds: number;
  /** The most reports of one sender, within `keepSenderSeconds`, that are sent on. The rest are only saved. */
  forwardPerSender: number;
}

/** `busy` means another report was being saved, so this one was not. */
export type IssueReportResult = 'saved' | 'sender_limit' | 'day_limit' | 'busy';

export const ISSUE_REPORT_LIMITS: IssueReportLimits = {
  perSender: 5,
  senderSeconds: 600,
  perDay: 500,
  keepDays: 180,
  keepSenderSeconds: 86_400,
  forwardPerSender: 3,
};
export const ISSUE_REPORT_BODY_MAX = 16 * 1024;

const MESSAGE_MAX = 2000;
const PAGE_MAX = 500;
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PAGE = /^\/[\x21-\x7e]*$/;
// Postgres text cannot hold a zero byte or half of a surrogate pair.
const HALF_PAIR = /\p{Surrogate}/gu;

/** The JSON object in a request body, or a 400. */
export function jsonObject(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HttpError(400, 'Send a JSON object');
  return value as Record<string, unknown>;
}

/** What a person wrote, trimmed and safe for Postgres, or a 400 that never repeats it. */
export function messageText(message: unknown, max = MESSAGE_MAX, what = 'a message'): string {
  const words = typeof message === 'string' ? message.replaceAll('\0', '').replace(HALF_PAIR, '').trim() : '';
  if (!words || words.length > max) throw new HttpError(400, `Send ${what} of 1 to ${max} characters`);
  return words;
}

/** The report in a request body, or a 400 that says which field is wrong and never repeats it. */
export function parseIssueReport(text: string): IssueReport {
  const { app, client, page, message } = jsonObject(text);
  if (typeof app !== 'string' || !NAME.test(app)) throw new HttpError(400, 'Wrong app');
  if (client !== undefined && client !== null && (typeof client !== 'string' || !NAME.test(client))) {
    throw new HttpError(400, 'Wrong client');
  }
  // A query or fragment can carry codes and tokens, so only the path is kept.
  const path = typeof page === 'string' ? page.split(/[?#]/, 1)[0]! : '';
  if (path.length > PAGE_MAX || !PAGE.test(path)) throw new HttpError(400, 'Wrong page');
  return { app, client: client ?? null, page: path, message: messageText(message) };
}

/** One sender's address as it is counted: an IPv4 address, or the /64 of an IPv6 one. */
function network(address: string): string {
  if (!address.includes(':') || address.includes('.')) return address;
  const [head = '', tail] = address.toLowerCase().split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(':') : [];
    while (groups.length + rest.length < 8) groups.push('0');
    groups.push(...rest);
  }
  return groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':');
}

/** A keyed hash of the sender's network, for the rate limit, so the address itself is never stored. */
export async function senderHash(secret: string, address: string): Promise<string> {
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', bytes.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, bytes.encode(`issue-report:${network(address)}`));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, '0')).join('');
}
