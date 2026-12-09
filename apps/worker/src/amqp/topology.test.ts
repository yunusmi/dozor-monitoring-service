import type { Channel } from 'amqplib';
import { describe, expect, it } from 'vitest';
import { DELIVER_QUEUE, DELIVER_QUEUE_ARGUMENTS } from '../notifier/core/topology.ts';
import { assertTopology, delayTier, delayTierWithin, RETRY_QUEUES } from './topology.ts';

describe('assertTopology', () => {
  it('declares the notifier delivery queue with its fixed arguments, next to the run topology (T-354)', async () => {
    const queues: { queue: string; options: unknown }[] = [];
    const channel = {
      assertExchange: () => Promise.resolve({}),
      assertQueue: (queue: string, options: unknown) => {
        queues.push({ queue, options });
        return Promise.resolve({ queue, messageCount: 0, consumerCount: 0 });
      },
      bindQueue: () => Promise.resolve({}),
    };
    await assertTopology(channel as unknown as Channel);
    expect(queues.filter((q) => q.queue === DELIVER_QUEUE)).toEqual([
      { queue: DELIVER_QUEUE, options: { durable: true, arguments: { ...DELIVER_QUEUE_ARGUMENTS } } },
    ]);
    expect(queues.map((q) => q.queue)).toEqual(expect.arrayContaining(['dozor.run.dead', ...RETRY_QUEUES]));
  });
});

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
