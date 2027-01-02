// The scheduler. Due times live in Postgres (check_due); every instance claims due rows with FOR NO KEY UPDATE SKIP LOCKED (it changes due_at only) in a transaction of
// dozor_system, publishes one job per environment and cloud location with publisher confirms, moves due_at past the slot and commits.
//
// No leader: the claim is the lock. Two instances never claim the same row at once (SKIP LOCKED), and a committed claim has moved due_at
// past the slot, so the slot is never claimed again. If the publish is confirmed but the commit fails, the row is claimed again with the
// same due_at and the same slot: the jobs are published again with the same idempotency keys and the consumers drop the copies. A crash
// before the commit rolls the claim back, a restart picks the row up where it was (a row late by more than one interval runs its latest
// grid point once, see planSlot).
//
// Rows are added for checks that have none (a check made by any path is scheduled), at the first point of the check's jittered grid.
// Heartbeat checks are not scheduled here (they have no location; T-171 evaluates them). Agent locations are not published here.
// A check whose cloud runs are paused (T-353, checks.cloud_paused_reason: the confirmation of its domain ended and it is over the limits of
// unconfirmed domains) keeps its due row and its grid: the row is claimed and moved as any other, no job is published. When it is resumed
// the next claim publishes its slot again (a row late by more than one interval runs its latest grid point once).
import type { Scope, SystemDatabase } from '@dozor/database/client';
import { z } from 'zod';
import { type Broker, BrokerUnavailableError, type OutgoingMessage } from '../amqp/broker.ts';
import { RUN_EXCHANGE } from '../amqp/topology.ts';
import { CHECK_KINDS, encodeJob, type RunJob } from '../jobs/job.ts';
import type { Logger } from '../logger.ts';
import { cloudEnvironments, cloudLocations, firstDueAt, planSlot, runKey, type ServiceEnvRow } from './slots.ts';

export interface SchedulerOptions {
  readonly db: SystemDatabase<unknown>;
  readonly broker: Pick<Broker, 'publish'>;
  readonly logger: Logger;
  readonly now?: () => number;
  /** Rows claimed per transaction. Small, so a claim transaction (and the row locks a result writer may wait for) is short. */
  readonly batchSize?: number;
  /** Claim transactions per tick at most (a backlog is worked off over several ticks, never in one endless loop). */
  readonly maxBatchesPerTick?: number;
  /** Checks without a due row added per seeding at most. */
  readonly seedBatchSize?: number;
  /** How often checks without a due row are looked for (an anti-join over all checks: not on every tick). */
  readonly seedEveryMs?: number;
  readonly tickMs?: number;
  /** Time limit of one claim transaction. Must stay above the broker's publisher confirm timeout (DEFAULT_CONFIRM_TIMEOUT_MS, 5 s). */
  readonly scopeTimeoutMs?: number;
  /**
   * The cloud locations of the installation that have a probe (config.ts CLOUD_LOCATIONS, T-546): no run is published for another one
   * (nobody would take it, the round does not wait for it). Absent: every known region (before T-546).
   */
  readonly cloudLocations?: readonly string[];
}

/** Default claim scope; longer than the broker's confirm timeout, so a blocked broker fails the publish (one warning) before the scope does. */
export const DEFAULT_SCOPE_TIMEOUT_MS = 10_000;

export interface TickReport {
  readonly seeded: number;
  readonly claimed: number;
  readonly published: number;
}

const CLAIM_SQL = `SELECT d.org_id, d.check_id, d.due_at, c.service_id, c.kind, c.interval_s, c.timeout_ms, c.run_from, c.env_ids, c.cloud_paused_reason
  FROM check_due d JOIN checks c ON c.org_id = d.org_id AND c.id = d.check_id
  WHERE d.due_at <= $1 AND c.kind <> 'heartbeat'
  ORDER BY d.due_at LIMIT $2
  FOR NO KEY UPDATE OF d SKIP LOCKED`;

const SERVICE_ENVS_SQL = `SELECT se.org_id, se.service_id, se.env_id, se.address_via
  FROM service_envs se JOIN environments e ON e.org_id = se.org_id AND e.id = se.env_id
  WHERE se.service_id = ANY ($1::uuid[]) AND se.enabled AND e.archived_at IS NULL`;

const MOVE_SQL = `UPDATE check_due d SET due_at = v.due_at
  FROM (SELECT unnest($1::uuid[]) AS org_id, unnest($2::uuid[]) AS check_id, unnest($3::timestamptz[]) AS due_at) v
  WHERE d.org_id = v.org_id AND d.check_id = v.check_id`;

const UNSCHEDULED_SQL = `SELECT c.org_id, c.id, c.interval_s FROM checks c
  WHERE c.kind <> 'heartbeat' AND NOT EXISTS (SELECT 1 FROM check_due d WHERE d.org_id = c.org_id AND d.check_id = c.id)
  LIMIT $1`;

const SEED_SQL = `INSERT INTO check_due (org_id, check_id, due_at)
  SELECT unnest($1::uuid[]), unnest($2::uuid[]), unnest($3::timestamptz[])
  ON CONFLICT DO NOTHING RETURNING check_id`;

const ClaimedRow = z.object({
  org_id: z.string(),
  check_id: z.string(),
  due_at: z.date(),
  service_id: z.string(),
  kind: z.string(),
  interval_s: z.number().int().positive(),
  timeout_ms: z.number().int().positive(),
  run_from: z.array(z.string()),
  env_ids: z.array(z.string()).nullable(),
  // Any value but null is a pause (a reason a later version adds is a pause as well: fail closed).
  cloud_paused_reason: z.string().nullable(),
});

const ServiceEnv = z.object({
  org_id: z.string(),
  service_id: z.string(),
  env_id: z.string(),
  address_via: z.enum(['cloud', 'agent']),
});

const Unscheduled = z.object({ org_id: z.string(), id: z.string(), interval_s: z.number().int().positive() });

type Query = Scope<unknown>['query'];

export class Scheduler {
  readonly #db: SystemDatabase<unknown>;
  readonly #broker: Pick<Broker, 'publish'>;
  readonly #logger: Logger;
  readonly #now: () => number;
  readonly #batchSize: number;
  readonly #maxBatches: number;
  readonly #seedBatch: number;
  readonly #tickMs: number;
  readonly #seedEveryMs: number;
  #lastSeedAt = Number.NEGATIVE_INFINITY;
  #brokerDown = false;
  readonly #scopeTimeoutMs: number;
  readonly #working: ReadonlySet<string> | null;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;
  #stopped = true;
  /**
   * Counts the calls of stop(): a tick that sees it change since it began ends after its current step. A count, not a flag, so a stop
   * reaches only the ticks in progress at that moment: a stop() before any start() (or after the loop ended) never leaves a later direct
   * tick() claiming nothing, and a loop of an earlier start() never reschedules itself after a stop-then-start.
   */
  #stops = 0;

  constructor(options: SchedulerOptions) {
    this.#db = options.db;
    this.#broker = options.broker;
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
    this.#batchSize = options.batchSize ?? 50;
    this.#maxBatches = options.maxBatchesPerTick ?? 20;
    this.#seedBatch = options.seedBatchSize ?? 500;
    this.#tickMs = options.tickMs ?? 1_000;
    this.#scopeTimeoutMs = options.scopeTimeoutMs ?? DEFAULT_SCOPE_TIMEOUT_MS;
    this.#seedEveryMs = options.seedEveryMs ?? 10_000;
    this.#working = options.cloudLocations === undefined ? null : new Set(options.cloudLocations);
  }

  /** Ticks every `tickMs` until `stop`; a failed tick is logged and the next one tries again. */
  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    const run = this.#stops;
    const loop = (): void => {
      if (this.#stopped || this.#stops !== run) return;
      const running: Promise<unknown> = this.tick()
        .then(
          () => {
            if (this.#brokerDown) this.#logger.info('scheduler.broker_back', {});
            this.#brokerDown = false;
          },
          (error: unknown) => {
            // A broker outage fails every tick: one warning per outage, not a stack every second.
            if (error instanceof BrokerUnavailableError) {
              if (!this.#brokerDown) this.#logger.warn('scheduler.broker_unavailable', { reason: error.message });
              this.#brokerDown = true;
            } else this.#logger.error('scheduler.tick_failed', error);
          },
        )
        .finally(() => {
          // A tick of an earlier start() that ends after a stop-then-start neither clears the new loop's tick nor schedules a second loop.
          if (this.#running === running) this.#running = null;
          if (!this.#stopped && this.#stops === run) this.#timer = setTimeout(loop, this.#tickMs);
        });
      this.#running = running;
    };
    loop();
  }

  /** Stops ticking and waits for the tick in progress (its transaction commits or rolls back). */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#stops += 1;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  /** One round: add missing due rows (every seedEveryMs), then claim and publish batches until nothing is due or the limit of batches is reached. */
  async tick(): Promise<TickReport> {
    const stops = this.#stops;
    const stopRequested = (): boolean => this.#stops !== stops;
    let seeded = 0;
    const now = this.#now();
    if (now -this.#lastSeedAt >= this.#seedEveryMs) {
      seeded = await this.seed();
      this.#lastSeedAt = now;
    }
    let claimed = 0;
    let published = 0;
    for (let batch = 0; batch < this.#maxBatches; batch += 1) {
      // A stop during a backlog pass ends it after the batch in progress (its transaction has committed), not after all of them.
      if (stopRequested()) break;
      const result = await this.claimBatch();
      claimed += result.claimed;
      published += result.published;
      if (result.claimed < this.#batchSize) break;
    }
    return { seeded, claimed, published };
  }

  /** Due rows for checks that have none, at the first point of their grid. */
  async seed(): Promise<number> {
    const now = this.#now();
    return this.#db.system(
      async ({ query }) => {
        const rows = (await query(UNSCHEDULED_SQL, [this.#seedBatch])).map((row) => Unscheduled.parse(row));
        if (rows.length === 0) return 0;
        const dues = rows.map((row) => new Date(firstDueAt(row.id, row.interval_s, now)));
        const inserted = await query(SEED_SQL, [rows.map((row) => row.org_id), rows.map((row) => row.id), dues]);
        // Only the rows this transaction inserted: another instance may have seeded the same checks at the same time.
        return inserted.length;
      },
      { timeoutMs: this.#scopeTimeoutMs },
    );
  }

  /** One claim transaction. */
  async claimBatch(): Promise<{ claimed: number; published: number }> {
    const now = this.#now();
    return this.#db.system(
      async ({ query }) => {
        const rows = (await query(CLAIM_SQL, [new Date(now), this.#batchSize])).map((row) => ClaimedRow.parse(row));
        if (rows.length === 0) return { claimed: 0, published: 0 };
        const envs = await serviceEnvironments(query, [...new Set(rows.map((row) => row.service_id))]);
        const messages: OutgoingMessage[] = [];
        const moves: { orgId: string; checkId: string; dueAt: Date }[] = [];
        for (const row of rows) {
          const plan = planSlot(row.check_id, row.interval_s, row.due_at.getTime(), now);
          moves.push({ orgId: row.org_id, checkId: row.check_id, dueAt: new Date(plan.nextDueAt) });
          if (!isRunnable(row.kind) || row.cloud_paused_reason !== null) continue;
          const envIds = cloudEnvironments(row.env_ids, envs.get(`${row.org_id}/${row.service_id}`) ?? []);
          for (const envId of envIds) {
            for (const location of cloudLocations(row.run_from)) {
              if (this.#working !== null && !this.#working.has(location)) continue;
              const job: RunJob = {
                v: 1,
                key: runKey(row.org_id, row.check_id, envId, location, plan.slotAt),
                orgId: row.org_id,
                checkId: row.check_id,
                envId,
                location,
                kind: row.kind,
                slotAt: plan.slotAt,
                expiresAt: plan.expiresAt,
                timeoutMs: row.timeout_ms,
              };
              messages.push({
                exchange: RUN_EXCHANGE,
                routingKey: location,
                body: encodeJob(job),
                options: {
                  persistent: true,
                  messageId: job.key,
                  contentType: 'application/json',
                  timestamp: Math.floor(now / 1000),
                },
              });
            }
          }
        }
        await query(MOVE_SQL, [moves.map((m) => m.orgId), moves.map((m) => m.checkId), moves.map((m) => m.dueAt)]);
        // Last before the commit: a confirmed publish followed by a failed commit only repeats the same keys.
        if (messages.length > 0) await this.#broker.publish(messages);
        return { claimed: rows.length, published: messages.length };
      },
      { timeoutMs: this.#scopeTimeoutMs },
    );
  }
}

const RUNNABLE: ReadonlySet<string> = new Set(CHECK_KINDS);
function isRunnable(kind: string): kind is RunJob['kind'] {
  return RUNNABLE.has(kind);
}

async function serviceEnvironments(query: Query, serviceIds: readonly string[]): Promise<Map<string, ServiceEnvRow[]>> {
  const rows = (await query(SERVICE_ENVS_SQL, [serviceIds])).map((row) => ServiceEnv.parse(row));
  const byService = new Map<string, ServiceEnvRow[]>();
  for (const row of rows) {
    const key = `${row.org_id}/${row.service_id}`;
    const list = byService.get(key) ?? [];
    list.push({ envId: row.env_id, addressVia: row.address_via });
    byService.set(key, list);
  }
  return byService;
}
