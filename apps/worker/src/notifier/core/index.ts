// The notifier: the outbox relay and the delivery consumer on the broker of the worker. The composition (worker.ts, config) passes
// the databases, the broker, the senders this deployment has and the explicit policy of the open questions (Q-21, Q-30).
import type { Broker } from '../../amqp/broker.ts';
import type { Logger } from '../../logger.ts';
import type { NotifierPolicy } from './audience.ts';
import { DeliveryConsumer, type MessageHandler } from './consumer.ts';
import { FanoutHandler } from './fanout.ts';
import { DELIVERY_CHANNELS, type DeliveryChannel } from './payload.ts';
import { OutboxRelay } from './relay.ts';
import type { SystemRunner, TenantRunner } from './rows.ts';

export type { NotifierPolicy } from './audience.ts';
export { roundInvalidPayload } from './payload.ts';
export { normaliseTemplate } from './render.ts';

export interface NotifierDeps {
  readonly app: TenantRunner;
  readonly system: SystemRunner;
  readonly broker: Pick<Broker, 'onConnect' | 'publish' | 'connected'>;
  readonly logger: Logger;
  readonly policy: NotifierPolicy;
  /** The senders of this deployment (EmailSender, WebhookSender; Telegram and push come with T-053 and T-054). */
  readonly senders: Partial<Readonly<Record<DeliveryChannel, MessageHandler>>>;
  /** false: only the consumer runs here (the relay runs in other instances). */
  readonly relay: boolean;
  readonly relayTickMs?: number;
  readonly prefetch?: number;
}

export interface RunningNotifier {
  readonly relay: OutboxRelay | null;
  readonly consumer: DeliveryConsumer;
  stop(graceMs: number): Promise<void>;
}

/** Register before `broker.start()`: the consumer subscribes on every connect. */
export function startNotifier(deps: NotifierDeps): RunningNotifier {
  // The fan-out writes deliveries for every channel that has a delivery kind, not only for the senders of this instance: a delivery
  // taken by an instance without its sender waits for one that has it (consumer.ts), so instances may differ in their senders.
  const deliverable: ReadonlySet<DeliveryChannel> = new Set(DELIVERY_CHANNELS);
  const consumer = new DeliveryConsumer({
    system: deps.system,
    broker: deps.broker,
    logger: deps.logger,
    handlers: { fanout: new FanoutHandler({ app: deps.app, logger: deps.logger, policy: deps.policy, senders: deliverable }), channels: deps.senders },
    ...(deps.prefetch === undefined ? {} : { prefetch: deps.prefetch }),
  });
  const relay = deps.relay
    ? new OutboxRelay({ system: deps.system, broker: deps.broker, logger: deps.logger, ...(deps.relayTickMs === undefined ? {} : { tickMs: deps.relayTickMs }) })
    : null;
  relay?.start();
  return {
    relay,
    consumer,
    async stop(graceMs) {
      await relay?.stop();
      await consumer.stop(graceMs);
    },
  };
}
