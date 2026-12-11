import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { archiveRequest, RESPONSE_HOURS } from '../src/archive.js';

const now = new Date();
const day = (offsetDays: number) => new Date(now.getTime() + offsetDays * 86_400_000).toISOString().slice(0, 10);

describe('archive requests', () => {
  it('answers in 30 days on Free, 7 days on Pro and within the hour on Team', () => {
    assert.deepEqual(RESPONSE_HOURS, { free: 720, pro: 168, team: 1 });
    for (const [plan, hours] of Object.entries(RESPONSE_HOURS) as [keyof typeof RESPONSE_HOURS, number][]) {
      const made = archiveRequest({ from: day(-400), to: day(-200) }, 'u1', plan, now);
      assert.ok(typeof made !== 'string');
      assert.equal(Date.parse(made.dueAt) - now.getTime(), hours * 3_600_000);
      assert.deepEqual([made.fromDay, made.toDay, made.requestedBy], [day(-400), day(-200), 'u1']);
    }
  });

  it('refuses days that are not real, the wrong way round or in the future', () => {
    assert.equal(archiveRequest({ from: '2025-02-30', to: day(-1) }, null, 'free', now), 'from and to must be days as YYYY-MM-DD');
    assert.equal(archiveRequest({ from: day(-1) }, null, 'free', now), 'from and to must be days as YYYY-MM-DD');
    assert.equal(archiveRequest({ from: 20250101, to: day(-1) }, null, 'free', now), 'from and to must be days as YYYY-MM-DD');
    assert.equal(archiveRequest({ from: day(-1), to: day(-2) }, null, 'free', now), 'from must be on or before to');
    assert.equal(archiveRequest({ from: day(-1), to: day(1) }, null, 'free', now), 'to cannot be in the future');
    assert.ok(typeof archiveRequest({ from: day(0), to: day(0) }, null, 'free', now) !== 'string');
  });

  it('refuses a range that starts before 2000, which Postgres cannot store as year 0', () => {
    assert.equal(archiveRequest({ from: '0000-01-01', to: '2000-01-01' }, null, 'free', now), 'from cannot be before 2000-01-01');
    assert.equal(archiveRequest({ from: '1999-12-31', to: '2000-01-01' }, null, 'free', now), 'from cannot be before 2000-01-01');
    assert.ok(typeof archiveRequest({ from: '2000-01-01', to: '2000-01-01' }, null, 'free', now) !== 'string');
  });
});
