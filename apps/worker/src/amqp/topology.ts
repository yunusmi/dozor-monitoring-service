// RabbitMQ topology of check runs. The broker only distributes work: due times live in Postgres (check_due), results in check_results.
//
//   dozor.run (direct, routing key = cloud location) -> dozor.run.<location>   quorum; one queue per cloud region, consumed by the
//                                                                               workers of that region
//   dozor.run.delay (fanout)                         -> dozor.run.delay        quorum, no consumer: a deferred job waits for its
//                                                                               per-message TTL and is dead-lettered back to dozor.run
//                                                                               with its original routing key
//   dozor.run.dead (fanout)                          -> dozor.run.dead         quorum dead-letter queue: invalid jobs, jobs out of
//                                                                               retries, jobs over the delivery limit, overflow
//
// Every queue is durable and of type quorum. The arguments are fixed: a queue declared again with other arguments closes the channel
// (PRECONDITION_FAILED), so a change needs a new queue name and a migration of the broker, never an edit here.
import type { Channel } from 'amqplib';
import { CLOUD_REGIONS } from '@dozor/contracts/common';

export const RUN_EXCHANGE = 'dozor.run';
export const DELAY_EXCHANGE = 'dozor.run.delay';
export const DEAD_EXCHANGE = 'dozor.run.dead';
export const DELAY_QUEUE = 'dozor.run.delay';
export const DEAD_QUEUE = 'dozor.run.dead';

export const runQueue = (location: string): string => `${RUN_EXCHANGE}.${location}`;

const DAY_MS = 86_400_000;

/** Run queue: a poison job that keeps killing consumers goes to the dead-letter queue after 5 deliveries. Overflow drops the oldest. */
export const RUN_QUEUE_ARGUMENTS = {
  'x-queue-type': 'quorum',
  'x-dead-letter-exchange': DEAD_EXCHANGE,
  'x-delivery-limit': 5,
  'x-max-length': 100_000,
  'x-overflow': 'drop-head',
} as const;

/** Delay queue: deferred jobs return to dozor.run; at-least-once dead-lettering (needs reject-publish) so a retry is not lost. */
export const DELAY_QUEUE_ARGUMENTS = {
  'x-queue-type': 'quorum',
  'x-dead-letter-exchange': RUN_EXCHANGE,
  'x-dead-letter-strategy': 'at-least-once',
  'x-overflow': 'reject-publish',
  'x-max-length': 100_000,
} as const;

/** Dead-letter queue: kept 7 days for inspection, bounded. */
export const DEAD_QUEUE_ARGUMENTS = {
  'x-queue-type': 'quorum',
  'x-message-ttl': 7 * DAY_MS,
  'x-max-length': 100_000,
  'x-overflow': 'drop-head',
} as const;

/** Declares everything (idempotent). Queues of every cloud region exist even without a consumer, so a run is never unroutable. */
export async function assertTopology(channel: Channel): Promise<void> {
  await channel.assertExchange(RUN_EXCHANGE, 'direct', { durable: true });
  await channel.assertExchange(DELAY_EXCHANGE, 'fanout', { durable: true });
  await channel.assertExchange(DEAD_EXCHANGE, 'fanout', { durable: true });
  await channel.assertQueue(DEAD_QUEUE, { durable: true, arguments: { ...DEAD_QUEUE_ARGUMENTS } });
  await channel.bindQueue(DEAD_QUEUE, DEAD_EXCHANGE, '');
  await channel.assertQueue(DELAY_QUEUE, { durable: true, arguments: { ...DELAY_QUEUE_ARGUMENTS } });
  await channel.bindQueue(DELAY_QUEUE, DELAY_EXCHANGE, '');
  for (const location of CLOUD_REGIONS) {
    await channel.assertQueue(runQueue(location), { durable: true, arguments: { ...RUN_QUEUE_ARGUMENTS } });
    await channel.bindQueue(runQueue(location), RUN_EXCHANGE, location);
  }
}
