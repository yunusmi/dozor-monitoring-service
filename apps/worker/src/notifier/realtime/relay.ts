// The realtime relay (T-287): committed outbox rows of kind `realtime` go to the topic exchange `dozor.realtime`, routing key
// `event.<org_id>`, body `{"kind":"event","event":<WsServerEvent>}`: exactly what the API ws relay consumes (apps/api ws/relay.ts).
//
// It is a claim of its own, never the notify poll: the notify relay (core/relay.ts POLL_SQL) skips kind `realtime`, and this relay
// selects only that kind, on its own timer and its own transactions. A burst of check results can therefore never delay a page, and a
// backlog of pages never delays the panel.
//
// One round, in one dozor_system transaction, by the clock of the database:
//  1. up to `batch` pending realtime rows are locked FOR NO KEY UPDATE SKIP LOCKED (two relays never take the same row) and written in
//     the same statement: `expired` when older than `maxAgeMs` (a stale hint is worth nothing: the panel refetches on every reconnect),
//     else `sent`;
//  2. each `sent` payload is read again (the column is data: realtime/event.ts, the rules of the API relay); one that fails is written
//     `failed` and counted, never published;
//  3. the rest is published as one batch with publisher confirms, BEFORE the commit. A publish that fails throws, the transaction rolls
//     back and the rows stay pending for the next round: at least once, and a copy is possible when the commit fails after the confirms
//     (events are invalidation hints, the API README "Order and loss").
// A full batch is followed at once by the next round, at most `roundsPerTick` rounds per tick. While the broker is down nothing is sent;
// rows older than `maxAgeMs` are still written `expired`, so the pending set stays bounded (rate x maxAgeMs).
import { type Broker, type OutgoingMessage, reason } from '../../amqp/broker.ts';
import { REALTIME_EXCHANGE } from '../../amqp/topology.ts';
import type { Logger } from '../../logger.ts';
import type { SystemRunner } from '../core/rows.ts';
import { readRealtimePayload, relayBody, relayRoutingKey } from './event.ts';

/** How often a relay looks for realtime rows (the panel's delay at most, plus the commit and the API hop). */
export const REALTIME_TICK_MS = 500;
/** Rows per round (one statement, one publish of the batch). */
export const REALTIME_BATCH = 500;
/** Rounds one tick runs at most while every round is full: REALTIME_BATCH x this per tick and instance. */
export const REALTIME_ROUNDS_PER_TICK = 10;
/** A realtime row older than this is written `expired` instead of being sent (and the broker drops a message older than this). */
export const REALTIME_MAX_AGE_MS = 60_000;
/** Time limit of one round's transaction; the publish inside it is bounded by the broker's confirm timeout (5 s). */
export const REALTIME_SCOPE_TIMEOUT_MS = 15_000;

/**
 * $1 batch, $2 max age in ms, $3 whether to send (false: only rows past the max age are taken, and written expired). The order is the
 * expression of the partial index outbox_pending_idx (realtime rows have neither next_retry_at nor due_at: it is their created_at).
 */
export const REALTIME_CLAIM_SQL = `WITH picked AS (
    SELECT org_id, id FROM outbox
     WHERE status = 'pending' AND kind = 'realtime'
       AND ($3::boolean OR created_at < now() - make_interval(secs => $2::double precision / 1000))
     ORDER BY coalesce(next_retry_at, due_at, created_at), id
     LIMIT $1
     FOR NO KEY UPDATE SKIP LOCKED)
  UPDATE outbox AS o
     SET status = CASE WHEN o.created_at < now() - make_interval(secs => $2::double precision / 1000) THEN 'expired' ELSE 'sent' END
    FROM picked
   WHERE o.org_id = picked.org_id AND o.id = picked.id
  RETURNING o.org_id, o.id, o.status, o.payload`;

/** Rows whose payload the relay refuses: $1 org ids, $2 row ids (pairwise). */
export const REALTIME_FAIL_SQL = `UPDATE outbox SET status = 'failed'
  WHERE (org_id, id) IN (SELECT * FROM unnest($1::uuid[], $2::bigint[])) AND kind = 'realtime'`;

export interface RealtimeRelayOptions {
  readonly system: SystemRunner;
  readonly broker: Pick<Broker, 'publish' | 'connected'>;
  readonly logger: Logger;
  readonly tickMs?: number;
  readonly batch?: number;
  readonly roundsPerTick?: number;
  readonly maxAgeMs?: number;
}

export interface RealtimeReport {
  readonly rounds: number;
  readonly published: number;
  readonly expired: number;
  /** Payloads refused by the checks of the API relay, written `failed`. */
  readonly invalid: number;
  /** A publish failed: its rows were rolled back to pending. */
  readonly publishFailed: boolean;
}

interface Round {
  readonly claimed: number;
  readonly published: number;
  readonly expired: number;
  readonly invalid: number;
}

/** Thrown inside the round's transaction so that it rolls back; caught by the tick. */
class PublishFailed extends Error {
  override readonly name = 'PublishFailed';
}

const ROW_ID = /^[1-9][0-9]{0,18}$/;

export class RealtimeRelay {
  readonly #o: RealtimeRelayOptions;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;
  #stopped = true;
  /** Set by stop(): a tick in flight ends after its current round. */
  #stopping = false;

  constructor(options: RealtimeRelayOptions) {
    const batch = options.batch ?? REALTIME_BATCH;
    const rounds = options.roundsPerTick ?? REALTIME_ROUNDS_PER_TICK;
    const maxAge = options.maxAgeMs ?? REALTIME_MAX_AGE_MS;
    if (!Number.isInteger(batch) || batch < 1 || batch > 10_000) throw new RangeError('batch must be an integer in 1..10000');
    if (!Number.isInteger(rounds) || rounds < 1) throw new RangeError('roundsPerTick must be a positive integer');
    if (!Number.isFinite(maxAge) || maxAge < 1_000) throw new RangeError('maxAgeMs must be at least 1000');
    this.#o = options;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#stopping = false;
    this.#schedule(0);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#stopping = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  /** Rounds until one is not full, `roundsPerTick` at most, or a publish fails. Throws when the database fails. */
  async tick(): Promise<RealtimeReport> {
    const batch = this.#o.batch ?? REALTIME_BATCH;
    const limit = this.#o.roundsPerTick ?? REALTIME_ROUNDS_PER_TICK;
    const report = { rounds: 0, published: 0, expired: 0, invalid: 0, publishFailed: false };
    while (report.rounds < limit) {
      let round: Round;
      try {
        round = await this.#round(batch);
      } catch (error) {
        if (!(error instanceof PublishFailed)) throw error;
        report.publishFailed = true;
        this.#o.logger.warn('realtime.publish_failed', { reason: reason(error.cause) });
        break;
      }
      report.rounds += 1;
      report.published += round.published;
      report.expired += round.expired;
      report.invalid += round.invalid;
      if (round.claimed < batch || this.#stopping) break;
    }
    if (report.expired > 0) this.#o.logger.warn('realtime.expired', { count: report.expired, maxAgeMs: this.#o.maxAgeMs ?? REALTIME_MAX_AGE_MS });
    if (report.invalid > 0) this.#o.logger.error('realtime.invalid', new Error('realtime outbox rows refused by the relay'), { count: report.invalid });
    return report;
  }

  #round(batch: number): Promise<Round> {
    const maxAgeMs = this.#o.maxAgeMs ?? REALTIME_MAX_AGE_MS;
    return this.#o.system.system(
      async ({ query }) => {
        // Asked once per round: a broker lost during the round fails the publish, and the round rolls back.
        const send = this.#o.broker.connected;
        const rows = await query(REALTIME_CLAIM_SQL, [batch, maxAgeMs, send]);
        // RETURNING has no order: oldest first, so that the events of one company leave in the order they were written.
        const ordered = rows
          .map((row) => ({ orgId: String(row['org_id']), id: String(row['id']), status: String(row['status']), payload: row['payload'] }))
          .sort((a, b) => compareIds(a.id, b.id));
        const messages: OutgoingMessage[] = [];
        const refused: { orgId: string; id: string }[] = [];
        let expired = 0;
        for (const row of ordered) {
          if (row.status === 'expired') {
            expired += 1;
            continue;
          }
          const read = readRealtimePayload(row.orgId, row.payload);
          if (!read.ok || row.status !== 'sent' || !ROW_ID.test(row.id)) {
            refused.push(row);
            continue;
          }
          messages.push({
            exchange: REALTIME_EXCHANGE,
            routingKey: relayRoutingKey(read.event),
            body: Buffer.from(relayBody(read.event), 'utf8'),
            // Not persistent: every queue of the API is exclusive and transient. A message older than a hint is worth is dropped.
            options: { persistent: false, contentType: 'application/json', expiration: String(maxAgeMs) },
          });
        }
        const valid = refused.filter((row) => ROW_ID.test(row.id));
        if (valid.length > 0) await query(REALTIME_FAIL_SQL, [valid.map((row) => row.orgId), valid.map((row) => row.id)]);
        if (messages.length > 0) {
          try {
            await this.#o.broker.publish(messages);
          } catch (error) {
            throw new PublishFailed('the broker did not take the realtime batch', { cause: error });
          }
        }
        return { claimed: rows.length, published: messages.length, expired, invalid: refused.length };
      },
      { timeoutMs: REALTIME_SCOPE_TIMEOUT_MS },
    );
  }

  #schedule(delayMs: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#running = this.tick()
        .catch((error: unknown) => this.#o.logger.error('realtime.relay_failed', error))
        .finally(() => {
          this.#running = null;
          this.#schedule(this.#o.tickMs ?? REALTIME_TICK_MS);
        });
    }, delayMs);
  }
}

/** bigint ids as decimal strings, compared by value (a malformed one sorts last; it is refused anyway). */
function compareIds(a: string, b: string): number {
  const okA = ROW_ID.test(a);
  const okB = ROW_ID.test(b);
  if (!okA || !okB) return okA === okB ? 0 : okA ? -1 : 1;
  return a.length === b.length ? (a < b ? -1 : a > b ? 1 : 0) : a.length - b.length;
}
