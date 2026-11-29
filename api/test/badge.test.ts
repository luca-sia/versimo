import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { badgeSvg, badgeText } from '../src/badge.js';

const base = { module: 'billing', last: '2.3.1', current: '2.4.0', next: null, rollout: 0, healthy: true, updatedAt: '2026-11-29T00:00:00Z' };

describe('status badge', () => {
  it('says current, next with its share, or unhealthy', () => {
    assert.deepEqual(badgeText(base), { label: 'billing', value: 'v2.4.0', colour: '#2e7d32' });
    assert.equal(badgeText({ ...base, next: '2.5.0', rollout: 0 }).value, 'v2.4.0');
    assert.equal(badgeText({ ...base, next: '2.5.0', rollout: 5 }).value, 'v2.4.0 · next v2.5.0 5%');
    assert.deepEqual(badgeText({ ...base, healthy: false }), { label: 'billing', value: 'v2.4.0 unhealthy', colour: '#c62828' });
  });

  it('escapes text so a name cannot inject markup', () => {
    const svg = badgeSvg('a<b', '"x"&', '#000');
    assert.ok(!svg.includes('a<b'));
    assert.match(svg, /a&#60;b/);
    assert.match(svg, /&#34;x&#34;&#38;/);
  });
});
