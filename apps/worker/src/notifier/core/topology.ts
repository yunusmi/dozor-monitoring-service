// RabbitMQ part of the notifier. The broker only carries "deliver this claimed row now": Postgres is the truth (the outbox row and its
// claim), so the queue may lose a message without losing a notification (the claim runs out and the relay publishes again).
//
//   default exchange, routing key dozor.notify.deliver -> dozor.notify.deliver   quorum; consumed by every notifier
//
// The relay publishes to the default exchange: a publish can never close the publisher channel with an unknown exchange, even right
// after a reconnect before the queue is declared again (an unroutable message is dropped, the claim brings it back).
// The queue is declared with the broker's topology (amqp/topology.ts assertTopology), before the broker counts as connected, and again by
// the delivery consumer: the relay's first claims after a start or a reconnect are never dropped for want of the queue (T-354).
// Queue arguments are fixed: a queue declared again with other arguments closes the channel, so a change needs a new queue name.
import type { Channel } from 'amqplib';
import { z } from 'zod';

export const DELIVER_QUEUE = 'dozor.notify.deliver';

/** Bounded; a poison message is dropped after 5 deliveries (the row itself stays and is claimed again). */
export const DELIVER_QUEUE_ARGUMENTS = {
  'x-queue-type': 'quorum',
  'x-delivery-limit': 5,
  'x-max-length': 100_000,
  'x-overflow': 'drop-head',
} as const;

export async function assertNotifierTopology(channel: Channel): Promise<void> {
  await channel.assertQueue(DELIVER_QUEUE, { durable: true, arguments: { ...DELIVER_QUEUE_ARGUMENTS } });
}

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const epochMs = z.number().int().min(0).max(8.64e15);

/** One claimed row: its key and the claim (last_attempt_at and next_retry_at the relay wrote). Keys only. */
export const ClaimSchema = z.strictObject({
  v: z.literal(1),
  orgId: uuid,
  id: z.string().regex(/^[1-9][0-9]{0,18}$/),
  claimedAt: epochMs,
  leaseUntil: epochMs,
});
export type Claim = z.infer<typeof ClaimSchema>;

const MAX_CLAIM_BYTES = 1024;

export function encodeClaim(claim: Claim): Buffer {
  return Buffer.from(JSON.stringify(ClaimSchema.parse(claim)), 'utf8');
}

export function decodeClaim(body: Buffer): Claim | null {
  if (body.length > MAX_CLAIM_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  const parsed = ClaimSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
