// The notifier: the outbox relay and the delivery consumer on the broker of the worker. The composition (worker.ts, config) passes
// the databases, the broker, the senders this deployment has and the explicit policy of the open questions (Q-21, Q-30).
// Status page mail (T-271, notifier/status): the fan-out of published updates runs in every consumer, the mail to a subscriber where
// the composition gives `statusMail`, the maintenance sweep wherever the relay runs.
import type { Broker } from '../../amqp/broker.ts';
import type { Logger } from '../../logger.ts';
import { StatusFanout } from '../status/fanout.ts';
import { MaintenanceSweep } from '../status/sweep.ts';
import type { NotifierPolicy } from './audience.ts';
import { DeliveryConsumer, type MessageHandler, type StatusHandler } from './consumer.ts';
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
  /** The mail to a subscriber of a status page (StatusMailSender); null: those rows wait for an instance that has it. */
  readonly statusMail?: StatusHandler | null;
  /** false: only the consumer runs here (the relay runs in other instances). The maintenance sweep runs with the relay. */
  readonly relay: boolean;
  readonly relayTickMs?: number;
  readonly sweepTickMs?: number;
  readonly prefetch?: number;
}

export interface RunningNotifier {
  readonly relay: OutboxRelay | null;
  /** The maintenance mail of status pages (T-271); runs with the relay. */
  readonly sweep: MaintenanceSweep | null;
  readonly consumer: DeliveryConsumer;
  stop(graceMs: number): Promise<void>;
}

/** Register before `broker.start()`: the consumer subscribes on every connect. */
export function startNotifier(deps: NotifierDeps): RunningNotifier {
  // The fan-out writes deliveries for every channel that has a delivery kind, not only for the senders of this instance: a delivery
  // taken by an instance without its sender waits for one that has it (consumer.ts), so instances may differ in their senders.
  const deliverable: ReadonlySet<DeliveryChannel> = new Set(DELIVERY_CHANNELS);
  const statusMail = deps.statusMail ?? null;
  const consumer = new DeliveryConsumer({
    system: deps.system,
    broker: deps.broker,
    logger: deps.logger,
    handlers: {
      fanout: new FanoutHandler({ app: deps.app, logger: deps.logger, policy: deps.policy, senders: deliverable }),
      channels: deps.senders,
      status: { fanout: new StatusFanout({ app: deps.app, logger: deps.logger }), ...(statusMail === null ? {} : { mail: statusMail }) },
    },
    ...(deps.prefetch === undefined ? {} : { prefetch: deps.prefetch }),
  });
  // realtime: false: the worker runs one realtime relay per instance itself, on the isolated channel, whatever WORKER_NOTIFIER says
  // (worker.ts, T-287); the notify relay must not run a second one on the main channel.
  const relay = deps.relay
    ? new OutboxRelay({ system: deps.system, broker: deps.broker, logger: deps.logger, realtime: false, ...(deps.relayTickMs === undefined ? {} : { tickMs: deps.relayTickMs }) })
    : null;
  const sweep = deps.relay
    ? new MaintenanceSweep({ system: deps.system, app: deps.app, logger: deps.logger, ...(deps.sweepTickMs === undefined ? {} : { tickMs: deps.sweepTickMs }) })
    : null;
  relay?.start();
  sweep?.start();
  return {
    relay,
    sweep,
    consumer,
    async stop(graceMs) {
      await Promise.all([relay?.stop(), sweep?.stop()]);
      await consumer.stop(graceMs);
    },
  };
}
