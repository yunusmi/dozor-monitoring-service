// The outbox relay. Every tick, in one dozor_system transaction and by the clock of the database:
//  1. the rows of the poll predicate (rows.ts POLL_SQL) are locked, FOR NO KEY UPDATE SKIP LOCKED: two relays never see the same row;
//  2. core decideSend decides each one; its `problems` are always logged, its `store` is always written (a wait restarted after a clock
//     step back is remembered only there, without the write it would restart on every look and never end);
//  3. expire and fail are written at once (an expired message is never sent);
//  4. a row to send is claimed (a wait of CLAIM_LEASE_MS, rows.ts lease) and, after the commit, published with publisher confirms.
// The retry state lives only in Postgres. A publish that fails, a broker that loses the message or a consumer that dies leaves the row
// claimed: when the claim runs out the row is due again and published again. While the broker is down nothing is claimed.
//
// Rows of kind `realtime` (T-287) are not polled here (rows.ts POLL_SQL). In the worker they have a RealtimeRelay of their own per
// instance (worker.ts, on the broker's isolated realtime channel) and startNotifier passes `realtime: false`. Built directly (tests,
// tools) the relay runs a RealtimeRelay beside it on the broker it is given, started and stopped with this one.
import { decideSend } from '@dozor/core/notify';
import { type Broker, reason } from '../../amqp/broker.ts';
import type { Logger } from '../../logger.ts';
import { RealtimeRelay, type RealtimeRelayOptions } from '../realtime/relay.ts';
import { CLAIM_LEASE_MS, CLOCK_SKEW_MS, policyOf, RELAY_BATCH, RELAY_TICK_MS, SCOPE_TIMEOUT_MS } from './params.ts';
import { coreMessage, databaseNow, lease, POLL_SQL, readOutboxRow, setStatus, storeNextRetry, type SystemRunner } from './rows.ts';
import { type Claim, DELIVER_QUEUE, encodeClaim } from './topology.ts';

export interface RelayOptions {
  readonly system: SystemRunner;
  readonly broker: Pick<Broker, 'publish' | 'connected'>;
  readonly logger: Logger;
  readonly tickMs?: number;
  readonly batch?: number;
  readonly claimLeaseMs?: number;
  /** The realtime relay beside this one (default: on, with its own defaults); false: none (the worker runs its own, worker.ts). */
  readonly realtime?: false | Partial<Pick<RealtimeRelayOptions, 'tickMs' | 'batch' | 'roundsPerTick' | 'maxAgeMs'>>;
}

export interface RelayReport {
  readonly published: number;
  readonly expired: number;
  readonly failed: number;
  readonly waiting: number;
  readonly stored: number;
  readonly skipped: number;
}

export class OutboxRelay {
  readonly #o: RelayOptions;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;
  #stopped = true;
  /** The realtime relay of this process (null: `realtime: false`). */
  readonly realtime: RealtimeRelay | null;

  constructor(options: RelayOptions) {
    this.#o = options;
    const realtime = options.realtime ?? {};
    this.realtime = realtime === false ? null : new RealtimeRelay({ system: options.system, broker: options.broker, logger: options.logger, ...realtime });
  }

  start(): void {
    this.#stopped = false;
    this.#schedule(0);
    this.realtime?.start();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    await Promise.all([this.#running, this.realtime?.stop()]);
  }

  /** One pass. Throws when the database fails (the loop logs it and tries again on the next tick). */
  async tick(): Promise<RelayReport> {
    const { logger } = this.#o;
    const claims: Claim[] = [];
    const counts = { published: 0, expired: 0, failed: 0, waiting: 0, stored: 0, skipped: 0 };
    const claimLeaseMs = this.#o.claimLeaseMs ?? CLAIM_LEASE_MS;
    // The claims are counted from the start of the transaction (now() of Postgres); the pass itself takes part of them.
    const startedAt = performance.now();
    await this.#o.system.system(
      async ({ query }) => {
        const now = await databaseNow(query);
        const rows = await query(POLL_SQL, [new Date(now), new Date(now + CLOCK_SKEW_MS), this.#o.batch ?? RELAY_BATCH]);
        // Asked once: a broker that comes back during the pass is used on the next one.
        const canPublish = this.#o.broker.connected;
        for (const raw of rows) {
          const row = readOutboxRow(raw);
          const where = { orgId: row.orgId, outboxId: row.id, kind: row.kind };
          const message = coreMessage(row);
          if (message === null) {
            counts.skipped += 1;
            logger.error('notifier.outbox_unknown_status', new Error('outbox row with an unknown status'), where);
            continue;
          }
          const decision = decideSend(message, now, policyOf(row.maxAttempts));
          if (decision.problems.length > 0) logger.warn('notifier.outbox_problems', { ...where, problems: decision.problems });
          switch (decision.action) {
            case 'expire':
              await setStatus(query, row, 'expired');
              counts.expired += 1;
              logger.warn('notifier.expired', { ...where, attempts: row.attempts });
              break;
            case 'fail':
              await setStatus(query, row, 'failed');
              counts.failed += 1;
              logger.warn('notifier.failed', { ...where, attempts: row.attempts, reason: decision.reason });
              break;
            case 'skip':
              counts.skipped += 1;
              logger.error('notifier.outbox_skipped', new Error('outbox row cannot be decided'), { ...where, reason: decision.reason });
              break;
            case 'wait':
              counts.waiting += 1;
              if (decision.store !== null) {
                await storeNextRetry(query, row, decision.store.nextRetryAtMs);
                counts.stored += 1;
              }
              break;
            case 'send': {
              if (!canPublish) break;
              await lease(query, row, now, claimLeaseMs);
              claims.push({ v: 1, orgId: row.orgId, id: row.id, claimedAt: now, leaseUntil: now + claimLeaseMs });
              break;
            }
          }
        }
      },
      { timeoutMs: SCOPE_TIMEOUT_MS },
    );
    // What is left of the claims when they are published. Nothing left: they are claimed again on a later pass (their messages
    // could only be stale). A message outliving its claim is useless (its take fails), so the broker drops it when the claim
    // lapses: a backlog never holds copies of lapsed claims that the fresh ones would wait behind.
    const leftMs = claimLeaseMs - Math.ceil(performance.now() - startedAt);
    if (claims.length > 0 && leftMs <= 0) {
      logger.warn('notifier.claims_lapsed', { count: claims.length, claimLeaseMs });
    } else if (claims.length > 0) {
      try {
        await this.#o.broker.publish(
          claims.map((claim) => ({
            exchange: '',
            routingKey: DELIVER_QUEUE,
            body: encodeClaim(claim),
            options: { persistent: true, contentType: 'application/json', expiration: String(leftMs) },
          })),
        );
        counts.published = claims.length;
        logger.info('notifier.published', { count: claims.length, passMs: Math.round(performance.now() - startedAt) });
      } catch (error) {
        // The rows stay claimed and are published again when the claim runs out.
        logger.warn('notifier.publish_failed', { count: claims.length, reason: reason(error) });
      }
    }
    return counts;
  }

  #schedule(delayMs: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#running = this.tick()
        .catch((error: unknown) => this.#o.logger.error('notifier.relay_failed', error))
        .finally(() => {
          this.#running = null;
          this.#schedule(this.#o.tickMs ?? RELAY_TICK_MS);
        });
    }, delayMs);
  }
}
