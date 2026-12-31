import { HttpError } from './http.js';
import { jsonObject, messageText } from './issue-reports.js';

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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The ticket in a request body, or a 400 that says which field is wrong and never repeats it. */
export function parseSupportTicket(text: string): Pick<SupportTicket, 'topic' | 'message' | 'projectId'> {
  const { topic, message, projectId } = jsonObject(text);
  if (!TOPICS.includes(topic as Topic)) throw new HttpError(400, 'Wrong topic');
  if (projectId !== undefined && projectId !== null && (typeof projectId !== 'string' || !UUID.test(projectId))) {
    throw new HttpError(400, 'Wrong projectId');
  }
  return { topic: topic as Topic, message: messageText(message), projectId: projectId?.toLowerCase() ?? null };
}
