import type { NewArchiveRequest } from './store.js';

export type Plan = 'free' | 'pro' | 'team';

const HOUR = 3_600_000;

/** How long Versimo has to answer an archive request on each plan. */
export const RESPONSE_HOURS: Record<Plan, number> = { free: 30 * 24, pro: 7 * 24, team: 1 };

/** How long each plan keeps history online before the nightly archive moves it to the NAS. */
export const KEEP_DAYS: Record<Plan, number> = { free: 7, pro: 90, team: 365 };

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The earliest day a request can start on. */
export const EARLIEST_DAY = '2000-01-01';

const isDay = (value: unknown): value is string =>
  typeof value === 'string' && DAY.test(value) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

/** Checks a requested day range. Returns the reason it is refused, or the request to store. */
export function archiveRequest(
  input: Record<string, unknown>,
  requestedBy: string | null,
  plan: Plan,
  now: Date,
): NewArchiveRequest | string {
  const { from, to } = input;
  if (!isDay(from) || !isDay(to)) return 'from and to must be days as YYYY-MM-DD';
  if (from > to) return 'from must be on or before to';
  if (from < EARLIEST_DAY) return `from cannot be before ${EARLIEST_DAY}`;
  if (to > now.toISOString().slice(0, 10)) return 'to cannot be in the future';
  return { requestedBy, fromDay: from, toDay: to, dueAt: new Date(now.getTime() + RESPONSE_HOURS[plan] * HOUR).toISOString() };
}
