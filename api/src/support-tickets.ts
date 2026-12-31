import { HttpError } from './http.js';
import { postIssueReport, type IssueForward } from './issue-forward.js';
import { jsonObject, messageText } from './issue-reports.js';
import type { Store } from './store.js';

export const TOPICS = ['question', 'problem', 'payment', 'legal', 'security', 'contract', 'person'] as const;
export type Topic = (typeof TOPICS)[number];

/** The topics a human at Versimo must answer. */
export const NEEDS_PERSON: readonly Topic[] = ['payment', 'legal', 'security', 'contract', 'person'];

export interface SupportTicket {
  id: string;
  topic: Topic;
  message: string;
  projectId: string | null;
  state: 'open' | 'answered' | 'closed';
  answer: string | null;
  createdAt: string;
  dueAt: string;
  answeredAt: string | null;
  closedAt: string | null;
}

export type NewSupportTicket = Pick<SupportTicket, 'topic' | 'message' | 'projectId' | 'createdAt' | 'dueAt'>;

/** A ticket as staff see it, with who wrote it. */
export type InboxTicket = SupportTicket & { from: { name: string | null; email: string | null }; projectName: string | null };

/** What a notice says of a ticket. Nothing of the customer. */
export type SupportNotice = Pick<SupportTicket, 'id' | 'topic' | 'dueAt'>;

export interface SupportNoticeRules {
  /** A notice that failed this many times is not tried again. */
  maxTries: number;
  /** How long a notice being sent, or one that failed, waits before it can be tried again. */
  retrySeconds: number;
}

export interface SupportTicketLimits {
  /** The most open tickets one person can have. */
  open: number;
  /** The most new tickets of one person within any 24 hours. */
  perDay: number;
  /** Tickets closed longer ago than this many days are deleted when the next one is saved. */
  keepDays: number;
}

export type SupportTicketResult = SupportTicket | 'no_project' | 'open_limit' | 'day_limit';

export const SUPPORT_TICKET_LIMITS: SupportTicketLimits = { open: 10, perDay: 20, keepDays: 180 };
export const SUPPORT_TICKET_BODY_MAX = 16 * 1024;
export const SUPPORT_TICKET_LIST_MAX = 50;

export const SUPPORT_INBOX_MAX = 50;
export const SUPPORT_NOTICE_RULES: SupportNoticeRules = { maxTries: 20, retrySeconds: 600 };

/** Where staff start an answer. A person reads and sends it, never the server. */
export const SUGGESTED_ANSWERS: Partial<Record<Topic, string>> = {
  payment:
    'Thank you for writing to us about a payment. Please open a new ticket with the date of the payment and the amount you saw, but no card details. A person will then check it.',
  legal:
    'Thank you for writing to us about a legal matter. Please open a new ticket that says who you are writing for and which part of Versimo this is about. A person will read it before we say anything more.',
  security:
    'Thank you for telling us about a security matter. Please open a new ticket that says what you saw and when you saw it. Please do not send keys or passwords. A person will then look into it.',
  contract:
    'Thank you for writing to us about a contract. Please open a new ticket with the name of your company and the document or term you are asking about. A person will then read it.',
  person:
    'Thank you for asking to talk to a person. Please open a new ticket that says what you need help with and which project it is about. A person will then read it.',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ANSWER_MAX = 4000;
/** Few, because a Worker is stopped soon after it has answered. */
const NOTICE_BATCH = 3;

/** The user ids in SUPPORT_STAFF, split by commas. Anything that is not a UUID is ignored. */
export function parseSupportStaff(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((id) => id.trim().toLowerCase())
    .filter((id) => UUID.test(id));
}

/** The answer in a request body, or a 400 that never repeats it. */
export function parseSupportAnswer(text: string): string {
  return messageText(jsonObject(text).answer, ANSWER_MAX, 'an answer');
}

/** Tells Lucaversia of waiting tickets, oldest first, and stops at the first failure. */
export async function sendSupportNotices(store: Store, to: IssueForward, appOrigin: string, send: typeof fetch): Promise<void> {
  for (let i = 0; i < NOTICE_BATCH; i += 1) {
    const notice = await store.claimSupportNotice(SUPPORT_NOTICE_RULES);
    if (!notice) return;
    const { id, topic, dueAt } = notice;
    const message = `A support ticket needs a person. Topic: ${topic}. Due: ${dueAt}. Open it at ${appOrigin}/app/support?ticket=${id}`;
    const outcome = await postIssueReport(to, { app: 'versimo', client: null, page: `/app/support?ticket=${id}`, message }, send);
    await store.settleSupportNotice(id, outcome);
  }
}

/** The ticket in a request body, or a 400 that says which field is wrong and never repeats it. */
export function parseSupportTicket(text: string): Pick<SupportTicket, 'topic' | 'message' | 'projectId'> {
  const { topic, message, projectId } = jsonObject(text);
  if (!TOPICS.includes(topic as Topic)) throw new HttpError(400, 'Wrong topic');
  if (projectId !== undefined && projectId !== null && (typeof projectId !== 'string' || !UUID.test(projectId))) {
    throw new HttpError(400, 'Wrong projectId');
  }
  return { topic: topic as Topic, message: messageText(message), projectId: projectId?.toLowerCase() ?? null };
}
