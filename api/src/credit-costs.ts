import type { Quality } from './ai.js';

/**
 * What our AI costs in credits on a paid plan (Catalin, LV-5941). Nothing is charged from this table yet: paid
 * plans need the shared credit book first (LV-5144). The free plan takes one credit a call, and an own key none.
 */
export const REVIEW_CREDITS: Readonly<Record<Quality, number>> = { fast: 2, balanced: 30, best: 60 };

const SIZES = { small: 0.5, typical: 1, large: 2 } as const;

export type JobSize = keyof typeof SIZES;

/** A fix costs twice a review. A small change costs half and a large one double. */
export const creditCost = (use: 'review' | 'fix', quality: Quality, size: JobSize = 'typical'): number =>
  REVIEW_CREDITS[quality] * (use === 'fix' ? 2 : 1) * SIZES[size];
