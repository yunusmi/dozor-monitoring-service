import { describe, expect, it } from 'vitest';
import { delayTier, RETRY_QUEUES } from './topology.ts';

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
