// A stop during a multi-batch tick (T-298): the tick ends after the batch in progress, not after the limit of batches.
import { describe, expect, it, type Mock, vi } from 'vitest';
import type { Logger } from '../logger.ts';
import { Scheduler } from './scheduler.ts';

const silent: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function make(): { scheduler: Scheduler; claim: Mock<Scheduler['claimBatch']>; seed: Mock<Scheduler['seed']> } {
  const scheduler = new Scheduler({ db: {} as never, broker: {} as never, logger: silent, batchSize: 2, maxBatchesPerTick: 20 });
  const claim = vi.fn<Scheduler['claimBatch']>();
  const seed = vi.fn<Scheduler['seed']>(() => Promise.resolve(0));
  scheduler.claimBatch = claim;
  scheduler.seed = seed;
  return { scheduler, claim, seed };
}

describe('Scheduler.tick and stop', () => {
  it('runs every batch of a backlog while not stopped', async () => {
    const { scheduler, claim } = make();
    claim.mockResolvedValueOnce({ claimed: 2, published: 2 }).mockResolvedValueOnce({ claimed: 2, published: 2 }).mockResolvedValueOnce({ claimed: 1, published: 1 });
    await expect(scheduler.tick()).resolves.toEqual({ seeded: 0, claimed: 5, published: 5 });
    expect(claim).toHaveBeenCalledTimes(3);
  });

  it('a stop during the first batch ends the tick after it', async () => {
    const { scheduler, claim } = make();
    claim.mockImplementation(() => {
      void scheduler.stop();
      return Promise.resolve({ claimed: 2, published: 2 });
    });
    await expect(scheduler.tick()).resolves.toEqual({ seeded: 0, claimed: 2, published: 2 });
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it('a stop during the seed claims no batch', async () => {
    const { scheduler, claim, seed } = make();
    seed.mockImplementation(() => {
      void scheduler.stop();
      return Promise.resolve(3);
    });
    await expect(scheduler.tick()).resolves.toEqual({ seeded: 3, claimed: 0, published: 0 });
    expect(claim).not.toHaveBeenCalled();
  });
});
