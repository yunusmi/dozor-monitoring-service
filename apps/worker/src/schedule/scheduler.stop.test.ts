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

  it('a stop() of a never-started scheduler leaves a later direct tick() whole (T-306)', async () => {
    const { scheduler, claim, seed } = make();
    await scheduler.stop();
    claim.mockResolvedValueOnce({ claimed: 2, published: 2 }).mockResolvedValueOnce({ claimed: 1, published: 1 });
    await expect(scheduler.tick()).resolves.toEqual({ seeded: 0, claimed: 3, published: 3 });
    expect(seed).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalledTimes(2);
  });

  it('a stop during one direct tick does not reach the next one', async () => {
    const { scheduler, claim } = make();
    claim.mockImplementationOnce(() => {
      void scheduler.stop();
      return Promise.resolve({ claimed: 2, published: 2 });
    });
    await expect(scheduler.tick()).resolves.toEqual({ seeded: 0, claimed: 2, published: 2 });
    claim.mockResolvedValueOnce({ claimed: 2, published: 2 }).mockResolvedValueOnce({ claimed: 0, published: 0 });
    await expect(scheduler.tick()).resolves.toEqual({ seeded: 0, claimed: 2, published: 2 });
    expect(claim).toHaveBeenCalledTimes(3);
  });
});

describe('Scheduler.start and stop (T-306)', () => {
  const TICK_MS = 1_000;

  function looping(): { scheduler: Scheduler; claim: Mock<Scheduler['claimBatch']> } {
    const scheduler = new Scheduler({ db: {} as never, broker: {} as never, logger: silent, batchSize: 2, maxBatchesPerTick: 20, tickMs: TICK_MS });
    const claim = vi.fn<Scheduler['claimBatch']>(() => Promise.resolve({ claimed: 0, published: 0 }));
    scheduler.claimBatch = claim;
    scheduler.seed = vi.fn<Scheduler['seed']>(() => Promise.resolve(0));
    return { scheduler, claim };
  }

  it('stop then start: the loop ticks again, one tick per interval (no second loop), and a final stop ends it', async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, claim } = looping();
      scheduler.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(claim).toHaveBeenCalledTimes(1);
      await scheduler.stop();
      await vi.advanceTimersByTimeAsync(5 * TICK_MS);
      expect(claim).toHaveBeenCalledTimes(1);

      scheduler.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(claim).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(3 * TICK_MS);
      expect(claim).toHaveBeenCalledTimes(5);

      await scheduler.stop();
      await vi.advanceTimersByTimeAsync(5 * TICK_MS);
      expect(claim).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a start before the stopped tick has ended does not leave two loops behind', async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, claim } = looping();
      let release: () => void = () => undefined;
      claim.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ claimed: 0, published: 0 });
          }),
      );
      scheduler.start();
      await vi.advanceTimersByTimeAsync(0);
      const stopping = scheduler.stop();
      scheduler.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(claim).toHaveBeenCalledTimes(2);
      release();
      await stopping;
      await vi.advanceTimersByTimeAsync(3 * TICK_MS);
      // only the loop of the second start: one tick per interval
      expect(claim).toHaveBeenCalledTimes(5);
      await scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a stop before any start, then start: the loop runs', async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, claim } = looping();
      await scheduler.stop();
      scheduler.start();
      await vi.advanceTimersByTimeAsync(TICK_MS);
      expect(claim).toHaveBeenCalledTimes(2);
      await scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
