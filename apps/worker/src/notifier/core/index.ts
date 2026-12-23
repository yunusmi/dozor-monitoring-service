// The notifier: the outbox relay and the delivery consumer on the broker of the worker. The composition (worker.ts, config) passes
// the databases, the broker, the senders this deployment has and the explicit policy of the open questions (Q-21, Q-30).
// Status page mail (T-271, notifier/status): the fan-out of published updates runs in every consumer, the mail to a subscriber where
// the composition gives `statusMail`, the maintenance sweep wherever the relay runs. The letter of an invite (T-251, notifier/invite) where
// the composition gives `inviteMail`. The account notices ownership_email and telegram_moved_email (T-427, notifier/account) where the
// composition gives `accountMail` (T-430).
// Person-addressed messages (T-340): the consumer sends deliveries and notices to the sender of their channel and hands every other
// message to the router below: incident and round_invalid messages to the fan-out, swap notices and the scheduled sends (digest,
// shift reminder, SLO burn) to the planner of notifier/oncall, which writes the notices.
import type { Broker } from '../../amqp/broker.ts';
import type { Logger } from '../../logger.ts';
import { StatusFanout } from '../status/fanout.ts';
import { MaintenanceSweep } from '../status/sweep.ts';
import type { NotifierPolicy } from './audience.ts';
import { PersonNoticePlanner } from '../oncall/planner.ts';
import type { PersonNoticePolicy } from '../oncall/params.ts';
import {
  type AccountHandler,
  DeliveryConsumer,
  type DeliveryOutcome,
  type InviteHandler,
  type MessageHandler,
  type StatusHandler,
  type TakenRow,
} from './consumer.ts';
import { FanoutHandler } from './fanout.ts';
import { DELIVERY_CHANNELS, type DeliveryChannel, type NoticeChannel } from './payload.ts';
import { OutboxRelay } from './relay.ts';
import type { SavepointTenantRunner, SystemRunner } from './rows.ts';

export type { NotifierPolicy } from './audience.ts';
export type { PersonNoticePolicy } from '../oncall/params.ts';
export { roundInvalidPayload } from './payload.ts';
export { normaliseTemplate } from './render.ts';

export interface NotifierDeps {
  /** The scope of a company with a savepoint (the fan-out records who was paged in one, T-380); an AppDatabase is one. */
  readonly app: SavepointTenantRunner;
  readonly system: SystemRunner;
  readonly broker: Pick<Broker, 'onConnect' | 'publish' | 'connected'>;
  readonly logger: Logger;
  readonly policy: NotifierPolicy;
  /** The open choices of the person-addressed notices (notifier/oncall/params.ts): INTERIM_PERSON_NOTICE_POLICY until the owner answers. */
  readonly notices: PersonNoticePolicy;
  /** The senders of this deployment (EmailSender, WebhookSender, PushSender, TelegramSender since T-300). */
  readonly senders: Partial<Readonly<Record<DeliveryChannel, MessageHandler>>>;
  /** The mail to a subscriber of a status page (StatusMailSender); null: those rows wait for an instance that has it. */
  readonly statusMail?: StatusHandler | null;
  /** The letter of an invite (InviteMailSender, T-251); null: those rows wait for an instance that has it. */
  readonly inviteMail?: InviteHandler | null;
  /** The account notices ownership_email and telegram_moved_email (AccountMailSender, T-427); null: those rows wait for an instance that has it. */
  readonly accountMail?: AccountHandler | null;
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

/**
 * The notice channels the planner writes notices for: email, push and telegram. Telegram joined with the answer to Q-114 (T-372): a
 * notice to a channel of the shared bot is sent only to a confirmed chat (the sender refuses any other as telegram.chat_unconfirmed), to
 * a person only to the Telegram account they linked (T-302, T-371).
 */
export const NOTICE_SENDERS: ReadonlySet<NoticeChannel> = new Set<NoticeChannel>(['email', 'push', 'telegram']);

export interface RouterOptions {
  /** incident and round_invalid messages. */
  readonly fanout: MessageHandler;
  /** oncall_swap, digest, shift_reminder and slo_burn messages, and the holds of notices (T-369) (notifier/oncall). */
  readonly planner: MessageHandler;
}

/**
 * The handler of every message that is not a channel delivery or notice (the consumer sends those to the senders itself). Exhaustive over the
 * kinds of payload.ts: a kind added there without a branch here does not compile. Unknown sources never get here: readMessage gives
 * null for them and the consumer fails the row as unreadable.
 */
export class MessageRouter implements MessageHandler {
  readonly #o: RouterOptions;

  constructor(options: RouterOptions) {
    this.#o = options;
  }

  handle(row: TakenRow, signal: AbortSignal): Promise<DeliveryOutcome> {
    const { message } = row;
    switch (message.kind) {
      case 'incident':
      case 'round_invalid':
        return this.#o.fanout.handle(row, signal);
      case 'oncall_swap':
      case 'digest':
      case 'shift_reminder':
      case 'slo_burn':
      // T-369: a swap notice or reminder held through quiet hours is planned again by the same planner
      case 'notice_hold':
        return this.#o.planner.handle(row, signal);
      // sent on their channel by the consumer itself (a missing sender waits there without counting an attempt)
      case 'notice':
      case 'delivery':
      case 'channel_test':
        return Promise.resolve({ kind: 'failed', reason: 'not_a_fanout' });
    }
  }
}

/** Register before `broker.start()`: the consumer subscribes on every connect. */
export function startNotifier(deps: NotifierDeps): RunningNotifier {
  // The fan-out writes deliveries for every channel that has a delivery kind, not only for the senders of this instance: a delivery
  // taken by an instance without its sender waits for one that has it (consumer.ts), so instances may differ in their senders.
  const deliverable: ReadonlySet<DeliveryChannel> = new Set(DELIVERY_CHANNELS);
  const statusMail = deps.statusMail ?? null;
  const inviteMail = deps.inviteMail ?? null;
  const accountMail = deps.accountMail ?? null;
  const router = new MessageRouter({
    fanout: new FanoutHandler({ app: deps.app, logger: deps.logger, policy: deps.policy, senders: deliverable }),
    planner: new PersonNoticePlanner({ app: deps.app, logger: deps.logger, policy: deps.policy, notices: deps.notices, channels: NOTICE_SENDERS }),
  });
  const consumer = new DeliveryConsumer({
    system: deps.system,
    broker: deps.broker,
    logger: deps.logger,
    handlers: {
      fanout: router,
      channels: deps.senders,
      status: { fanout: new StatusFanout({ app: deps.app, logger: deps.logger }), ...(statusMail === null ? {} : { mail: statusMail }) },
      ...(inviteMail === null ? {} : { invite: inviteMail }),
      ...(accountMail === null ? {} : { account: accountMail }),
    },
    ...(deps.prefetch === undefined ? {} : { prefetch: deps.prefetch }),
  });
  // Notify rows only: the realtime rows have a relay of their own on every worker instance, on the isolated channel (worker.ts, T-287).
  const relay = deps.relay
    ? new OutboxRelay({ system: deps.system, broker: deps.broker, logger: deps.logger, ...(deps.relayTickMs === undefined ? {} : { tickMs: deps.relayTickMs }) })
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
