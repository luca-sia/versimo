import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { QUALITIES, type Quality } from '../src/ai.js';
import { creditCost, REVIEW_CREDITS } from '../src/credit-costs.js';

const all = Object.keys(QUALITIES) as Quality[];

describe('credit costs', () => {
  it('has a price for every quality', () => {
    assert.deepEqual(Object.keys(REVIEW_CREDITS), all);
  });

  it('charges the approved credits for a review and a fix', () => {
    assert.deepEqual(all.map((q) => creditCost('review', q)), [2, 30, 60]);
    assert.deepEqual(all.map((q) => creditCost('fix', q)), [4, 60, 120]);
  });

  it('halves a small change and doubles a large one', () => {
    assert.deepEqual(all.map((q) => creditCost('review', q, 'small')), [1, 15, 30]);
    assert.deepEqual(all.map((q) => creditCost('review', q, 'large')), [4, 60, 120]);
    assert.deepEqual(all.map((q) => creditCost('fix', q, 'small')), [2, 30, 60]);
    assert.deepEqual(all.map((q) => creditCost('fix', q, 'large')), [8, 120, 240]);
  });
});
