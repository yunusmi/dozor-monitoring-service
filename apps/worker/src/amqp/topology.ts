// RabbitMQ topology of check runs. The broker only distributes work: due times live in Postgres (check_due), results in check_results.
//
//   dozor.run (direct, routing key = cloud location) -> dozor.run.<location>   quorum; one queue per cloud region, consumed by the
//                                                                               workers of that region
//   dozor.run.retry (headers, dozor-delay = tier)     -> dozor.run.retry.<tier> quorum, no consumer, one queue per delay tier (1s, 5s,
//                                                                               15s, 60s) with a queue-level TTL: every message of a
//                                                                               queue waits equally long, so a long delay never blocks a
//                                                                               short one (per-message TTL expires only at the head).
//                                                                               Dead-lettered back to dozor.run with the original
//                                                                               routing key (the location)
//   dozor.run.dead (fanout)                          -> dozor.run.dead         quorum dead-letter queue: invalid jobs, jobs out of
//                                                                               retries, jobs over the delivery limit, overflow
//
// Every queue is durable and of type quorum. The arguments are fixed: a queue declared again with other arguments closes the channel
// (PRECONDITION_FAILED), so a change needs a new queue name and a migration of the broker, never an edit here.
//
//   dozor.realtime (topic, durable)                  -> no queue of the worker; every API instance binds an exclusive auto-delete queue
//                                                       of its own (apps/api ws/relay.ts). The worker's realtime relay publishes the
//                                                       committed `realtime` outbox rows there (notifier/realtime/relay.ts), routing key
//                                                       `event.<org_id>`. Declared exactly as the API declares it (same type, durable,
//                                                       no arguments): either side may come first. Declared and published on a channel of
//                                                       its own (REALTIME_CHANNEL, assertRealtimeTopology), never with the rest: a missing
//                                                       permission on it closes only that channel (amqp/broker.ts, isolated channels).
//
//   dozor.notify.deliver (default exchange)          -> declared here as well (notifier/core/topology.ts assertNotifierTopology), not only
//                                                       by the delivery consumer: it exists before the broker counts as connected.
import type { Channel } from 'amqplib';
import { CLOUD_REGIONS } from '@dozor/contracts/common';
import { assertNotifierTopology } from '../notifier/core/topology.ts';

export const RUN_EXCHANGE = 'dozor.run';
export const RETRY_EXCHANGE = 'dozor.run.retry';
// Not `x-`: a headers exchange ignores headers that start with `x-` when it matches.
export const DELAY_HEADER = 'dozor-delay';
export const DEAD_EXCHANGE = 'dozor.run.dead';
/** The realtime feed of the panel (apps/api ws/relay.ts REALTIME_EXCHANGE). */
export const REALTIME_EXCHANGE = 'dozor.realtime';
/** The isolated confirm channel of the broker that declares and publishes REALTIME_EXCHANGE (amqp/broker.ts BrokerOptions.isolated). */
export const REALTIME_CHANNEL = 'realtime';

/** Delay tiers in milliseconds, ascending. A delay is rounded up to the next tier, the longest is the cap. */
export const DELAY_TIERS_MS = [1_000, 5_000, 15_000, 60_000] as const;
export type DelayTier = (typeof DELAY_TIERS_MS)[number];
export const tierName = (tier: DelayTier): string => `${tier / 1000}s`;
export const retryQueue = (tier: DelayTier): string => `${RETRY_EXCHANGE}.${tierName(tier)}`;
export const RETRY_QUEUES: readonly string[] = DELAY_TIERS_MS.map(retryQueue);

/** The tier a deferral waits in: the shortest one that is at least `delayMs`, or the longest. */
export function delayTier(delayMs: number): DelayTier {
  return DELAY_TIERS_MS.find((tier) => tier >= delayMs) ?? 60_000;
}

/** The longest tier that is not longer than `budgetMs` (a deferral that must not overshoot a deadline), at least the shortest tier. */
export function delayTierWithin(budgetMs: number): DelayTier {
  return [...DELAY_TIERS_MS].reverse().find((tier) => tier <= budgetMs) ?? DELAY_TIERS_MS[0];
}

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

/** Retry queue of one tier: deferred jobs return to dozor.run; at-least-once dead-lettering (needs reject-publish) so a retry is not lost. */
export const retryQueueArguments = (tier: DelayTier) => ({
  'x-queue-type': 'quorum',
  'x-message-ttl': tier,
  'x-dead-letter-exchange': RUN_EXCHANGE,
  'x-dead-letter-strategy': 'at-least-once',
  'x-overflow': 'reject-publish',
  'x-max-length': 100_000,
});

/** Dead-letter queue: kept 7 days for inspection, bounded. */
export const DEAD_QUEUE_ARGUMENTS = {
  'x-queue-type': 'quorum',
  'x-message-ttl': 7 * DAY_MS,
  'x-max-length': 100_000,
  'x-overflow': 'drop-head',
} as const;

/** The setup of the realtime channel (REALTIME_CHANNEL): the exchange only, as the API declares it. */
export async function assertRealtimeTopology(channel: Channel): Promise<void> {
  await channel.assertExchange(REALTIME_EXCHANGE, 'topic', { durable: true });
}

/**
 * Declares everything but the realtime exchange (assertRealtimeTopology, on its own channel); idempotent. Queues of every cloud region
 * exist even without a consumer, so a run is never unroutable.
 *
 * The notifier's queue too (T-354): the broker runs this before it sets its publisher (`connected`), and the outbox relay publishes as
 * soon as it is connected, possibly before the delivery consumer's setup declared the queue. On a vhost without it those first claims
 * would be confirmed but unroutable, dropped, and sent only when their claim runs out (60 s late).
 */
export async function assertTopology(channel: Channel): Promise<void> {
  await assertNotifierTopology(channel);
  await channel.assertExchange(RUN_EXCHANGE, 'direct', { durable: true });
  await channel.assertExchange(RETRY_EXCHANGE, 'headers', { durable: true });
  await channel.assertExchange(DEAD_EXCHANGE, 'fanout', { durable: true });
  await channel.assertQueue(DEAD_QUEUE, { durable: true, arguments: { ...DEAD_QUEUE_ARGUMENTS } });
  await channel.bindQueue(DEAD_QUEUE, DEAD_EXCHANGE, '');
  for (const tier of DELAY_TIERS_MS) {
    await channel.assertQueue(retryQueue(tier), { durable: true, arguments: retryQueueArguments(tier) });
    await channel.bindQueue(retryQueue(tier), RETRY_EXCHANGE, '', { 'x-match': 'all', [DELAY_HEADER]: tierName(tier) });
  }
  for (const location of CLOUD_REGIONS) {
    await channel.assertQueue(runQueue(location), { durable: true, arguments: { ...RUN_QUEUE_ARGUMENTS } });
    await channel.bindQueue(runQueue(location), RUN_EXCHANGE, location);
  }
}
