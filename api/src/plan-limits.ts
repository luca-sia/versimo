import { FREE_CREDITS_PER_MONTH } from './ai.js';

/** What a person's plan allows in Versimo. */
export interface PlanLimits {
  /** Most projects the person may own. */
  projects: number;
  /** Free AI credits a month, on the slow basic model. After them the person adds their own AI key. */
  aiCreditsPerMonth: number;
}

/** The free plan: one project and 100 slow basic AI credits a month (Catalin, LV-2567). */
export const FREE_PLAN_LIMITS: PlanLimits = { projects: 1, aiCreditsPerMonth: FREE_CREDITS_PER_MONTH };

/** The limits of one person's plan. */
export type PlanLimitsOf = (ownerId: string) => Promise<PlanLimits>;

/**
 * Plan limits are off unless PLAN_LIMITS is exactly "on". Plans are not stored per person yet, so when
 * they are on, everyone is on the free plan.
 */
export function planLimitsFrom(env: { PLAN_LIMITS?: string }): PlanLimitsOf | undefined {
  return env.PLAN_LIMITS === 'on' ? async () => FREE_PLAN_LIMITS : undefined;
}

/** The sentence a person gets when they ask for one project more than their plan allows. */
export const projectLimitSentence = (limit: number): string =>
  `Your plan allows ${limit === 1 ? 'one project' : `${limit} projects`}. Remove a project or move to a bigger plan to add another.`;
