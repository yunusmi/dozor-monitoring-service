import { describe, expect, it } from 'vitest';
import { delayTier, delayTierWithin, RETRY_QUEUES } from './topology.ts';

describe('delay tiers', () => {
  it('rounds a delay up to the next tier and caps it at the longest', () => {
    expect([0, 500, 1_000, 1_001, 5_000, 9_000, 15_001, 60_000, 3_600_000].map(delayTier)).toEqual([
      1_000, 1_000, 1_000, 5_000, 5_000, 15_000, 60_000, 60_000, 60_000,
    ]);
  });

  it('has one retry queue per tier', () => {
    expect(RETRY_QUEUES).toEqual(['dozor.run.retry.1s', 'dozor.run.retry.5s', 'dozor.run.retry.15s', 'dozor.run.retry.60s']);
  });
});

describe('delayTierWithin', () => {
  it('picks the largest tier not above the budget, at least the shortest', () => {
    expect([0, -5, 999, 1_000, 4_999, 5_000, 14_999, 15_000, 59_999, 60_000, 3_600_000].map(delayTierWithin)).toEqual([
      1_000, 1_000, 1_000, 1_000, 1_000, 5_000, 5_000, 15_000, 15_000, 60_000, 60_000,
    ]);
  });
});
