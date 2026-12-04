// The schedule of heartbeat checks. A heartbeat has no probe location, so the run scheduler (src/schedule/scheduler.ts) leaves it out;
// this sweep uses the same table and the same claim:
//  1. seed: a heartbeat check without a check_due row gets one, due now (dozor_system);
//  2. claim: due heartbeat rows are locked with FOR NO KEY UPDATE SKIP LOCKED and moved `leaseMs` ahead in one dozor_system
//     transaction, so no other instance takes them meanwhile, and a sweep that dies leaves them due again after the lease;
//  3. evaluate each claimed check in the scope of its company (dozor_app): lock the due row, read ONE snapshot of the log, decide
//     (evaluate.ts), write the result once per round and environment, and set due_at to the next evaluation (the deadline of the due
//     fire, at the latest the check's interval).
// Every check is evaluated on its own: a throw of one is caught, logged and written as a no_data result of that check (in a scope of
// its own), the others go on. Clock: the database's (signals are stamped by it).
import type { AppDatabase, Scope, SystemDatabase } from '@dozor/database/client';
import { insertResults, type NewResult } from '@dozor/database/models/ops';
import { z } from 'zod';
import type { Logger } from '../../logger.ts';
import { decideHeartbeat, type HeartbeatSnapshot } from './evaluate.ts';
import { HEARTBEAT_LOCATION } from './rules.ts';

export interface HeartbeatSweepOptions {
  readonly system: SystemDatabase<unknown>;
  readonly app: AppDatabase<unknown>;
  readonly logger: Logger;
  readonly tickMs?: number;
  /** Rows claimed per transaction. */
  readonly batchSize?: number;
  readonly maxBatchesPerTick?: number;
  /** How far a claim moves due_at; the evaluation sets the real next time. */
  readonly leaseMs?: number;
  /** Checks evaluated at the same time. */
  readonly concurrency?: number;
  readonly scopeTimeoutMs?: number;
  /** How often checks without a due row are looked for. */
  readonly seedEveryMs?: number;
}

export interface SweepReport {
  readonly seeded: number;
  readonly claimed: number;
  readonly written: number;
  readonly failed: number;
}

const SEED_SQL = `INSERT INTO check_due (org_id, check_id, due_at)
  SELECT c.org_id, c.id, now() FROM checks c
   WHERE c.kind = 'heartbeat' AND NOT EXISTS (SELECT 1 FROM check_due d WHERE d.org_id = c.org_id AND d.check_id = c.id)
   LIMIT $1
  ON CONFLICT DO NOTHING RETURNING check_id`;

const CLAIM_SQL = `SELECT d.org_id, d.check_id, c.interval_s
  FROM check_due d JOIN checks c ON c.org_id = d.org_id AND c.id = d.check_id
  WHERE d.due_at <= now() AND c.kind = 'heartbeat'
  ORDER BY d.due_at LIMIT $1
  FOR NO KEY UPDATE OF d SKIP LOCKED`;

const LEASE_SQL = `UPDATE check_due SET due_at = now() + make_interval(secs => $3)
  WHERE org_id = ANY ($1::uuid[]) AND check_id = ANY ($2::uuid[])`;

const LOCK_SQL = 'SELECT 1 AS found FROM check_due WHERE org_id = $1 AND check_id = $2 FOR NO KEY UPDATE';

// ONE statement, so every event field, sinceMs and the clock come from the same snapshot (and the clock is the database's). Each
// field is a top-1 lookup by event and time, which the index (org_id, check_id, event, at DESC) of T-192 serves; nothing aggregates
// over the whole log. Times are cut to milliseconds, the precision of the evaluation: the first /start of the open run is at least
// one millisecond after the last ping, /finish and /fail, also after the cut.
const SNAPSHOT_SQL = `WITH c AS (
    SELECT config, date_trunc('milliseconds', created_at) AS since_at FROM checks WHERE org_id = $1 AND id = $2 AND kind = 'heartbeat'
  ), l AS (
    SELECT
      (SELECT date_trunc('milliseconds', r.at) FROM heartbeat_runs r
        WHERE r.org_id = $1 AND r.check_id = $2 AND r.event = 'ping' AND r.at >= c.since_at ORDER BY r.at DESC LIMIT 1) AS last_ping,
      (SELECT date_trunc('milliseconds', r.at) FROM heartbeat_runs r
        WHERE r.org_id = $1 AND r.check_id = $2 AND r.event = 'start' AND r.at >= c.since_at ORDER BY r.at DESC LIMIT 1) AS last_start,
      (SELECT date_trunc('milliseconds', r.at) FROM heartbeat_runs r
        WHERE r.org_id = $1 AND r.check_id = $2 AND r.event = 'finish' AND r.at >= c.since_at ORDER BY r.at DESC LIMIT 1) AS last_finish,
      (SELECT date_trunc('milliseconds', r.at) FROM heartbeat_runs r
        WHERE r.org_id = $1 AND r.check_id = $2 AND r.event = 'fail' AND r.at >= c.since_at ORDER BY r.at DESC LIMIT 1) AS last_fail
    FROM c
  )
  SELECT c.config, c.since_at, l.last_ping, l.last_start, l.last_finish, l.last_fail,
         (SELECT date_trunc('milliseconds', r.at) FROM heartbeat_runs r
           WHERE r.org_id = $1 AND r.check_id = $2 AND r.event = 'start'
             AND r.at >= coalesce(greatest(l.last_ping, l.last_finish, l.last_fail) + interval '1 millisecond', c.since_at)
             AND r.at >= c.since_at
           ORDER BY r.at ASC LIMIT 1) AS first_start,
         date_trunc('milliseconds', statement_timestamp()) AS now_at
    FROM c CROSS JOIN l`;

// The environments a heartbeat result is written for: those of its service that are enabled and not archived (limited to env_ids);
// a service without any environment row (a cron job has no address) stands for every environment of the company.
const ENVS_SQL = `SELECT e.id FROM checks c JOIN environments e ON e.org_id = c.org_id
  WHERE c.org_id = $1 AND c.id = $2 AND e.archived_at IS NULL AND (c.env_ids IS NULL OR e.id = ANY (c.env_ids))
    AND (EXISTS (SELECT 1 FROM service_envs se WHERE se.org_id = c.org_id AND se.service_id = c.service_id AND se.env_id = e.id AND se.enabled)
         OR NOT EXISTS (SELECT 1 FROM service_envs se WHERE se.org_id = c.org_id AND se.service_id = c.service_id))
  ORDER BY e.id`;

const EXISTING_SQL = `SELECT env_id FROM check_results_of_org
  WHERE check_id = $1 AND env_id = ANY ($2::uuid[]) AND location = $3 AND round_at = $4 AND time >= $4`;

const CLOCK_SQL = "SELECT date_trunc('milliseconds', statement_timestamp()) AS now_at";

const MOVE_SQL = 'UPDATE check_due SET due_at = $3 WHERE org_id = $1 AND check_id = $2';

const Claimed = z.object({ org_id: z.string(), check_id: z.string(), interval_s: z.number().int().positive() });
const time = z.date().nullable();
const Snapshot = z.object({
  config: z.unknown(),
  since_at: z.date(),
  last_ping: time,
  last_start: time,
  last_finish: time,
  last_fail: time,
  first_start: time,
  now_at: z.date(),
});

const ms = (date: Date | null): number | null => (date === null ? null : date.getTime());

interface ClaimedCheck {
  readonly orgId: string;
  readonly checkId: string;
  readonly intervalS: number;
}

export class HeartbeatSweep {
  readonly #o: HeartbeatSweepOptions;
  readonly #tickMs: number;
  readonly #scopeTimeoutMs: number;
  #lastSeedAt = Number.NEGATIVE_INFINITY;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;
  #stopped = true;

  constructor(options: HeartbeatSweepOptions) {
    this.#o = options;
    this.#tickMs = options.tickMs ?? 1_000;
    this.#scopeTimeoutMs = options.scopeTimeoutMs ?? 10_000;
  }

  /** Ticks every `tickMs` until `stop`; a failed tick is logged and the next one tries again. */
  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    const loop = (): void => {
      if (this.#stopped) return;
      this.#running = this.tick()
        .catch((error: unknown) => this.#o.logger.error('heartbeat.tick_failed', error))
        .finally(() => {
          this.#running = null;
          if (!this.#stopped) this.#timer = setTimeout(loop, this.#tickMs);
        });
    };
    loop();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  async tick(): Promise<SweepReport> {
    let seeded = 0;
    const now = Date.now();
    if (now - this.#lastSeedAt >= (this.#o.seedEveryMs ?? 10_000)) {
      seeded = await this.seed();
      this.#lastSeedAt = now;
    }
    const batchSize = this.#o.batchSize ?? 50;
    let claimed = 0;
    let written = 0;
    let failed = 0;
    for (let batch = 0; batch < (this.#o.maxBatchesPerTick ?? 20); batch += 1) {
      const checks = await this.claim(batchSize);
      claimed += checks.length;
      const concurrency = Math.max(1, this.#o.concurrency ?? 8);
      for (let i = 0; i < checks.length; i += concurrency) {
        const outcomes = await Promise.all(checks.slice(i, i + concurrency).map((check) => this.evaluate(check)));
        for (const outcome of outcomes) {
          if (outcome === 'failed') failed += 1;
          else written += outcome;
        }
      }
      if (checks.length < batchSize) break;
    }
    return { seeded, claimed, written, failed };
  }

  /** Due rows for heartbeat checks that have none. */
  async seed(): Promise<number> {
    return this.#o.system.system(async ({ query }) => (await query(SEED_SQL, [500])).length, { timeoutMs: this.#scopeTimeoutMs });
  }

  /** Locks due heartbeat rows and moves them a lease ahead, in one transaction. */
  async claim(batchSize: number): Promise<ClaimedCheck[]> {
    return this.#o.system.system(
      async ({ query }) => {
        const rows = (await query(CLAIM_SQL, [batchSize])).map((row) => Claimed.parse(row));
        if (rows.length === 0) return [];
        await query(LEASE_SQL, [rows.map((row) => row.org_id), rows.map((row) => row.check_id), (this.#o.leaseMs ?? 60_000) / 1000]);
        return rows.map((row) => ({ orgId: row.org_id, checkId: row.check_id, intervalS: row.interval_s }));
      },
      { timeoutMs: this.#scopeTimeoutMs },
    );
  }

  /** One check: the number of results written, or 'failed' when it could not be evaluated (a no_data result says so). */
  async evaluate(check: ClaimedCheck): Promise<number | 'failed'> {
    try {
      return await this.#o.app.tenant(check.orgId, { timeoutMs: this.#scopeTimeoutMs }, (scope) => this.#evaluate(scope, check));
    } catch (error) {
      this.#o.logger.error('heartbeat.evaluation_failed', error, { checkId: check.checkId });
      await this.#reportFailure(check).catch((reportError: unknown) =>
        this.#o.logger.error('heartbeat.failure_unreported', reportError, { checkId: check.checkId }),
      );
      return 'failed';
    }
  }

  async #evaluate({ query }: Scope<unknown>, check: ClaimedCheck): Promise<number> {
    // the check was deleted: its due row went with it
    if ((await query(LOCK_SQL, [check.orgId, check.checkId])).length === 0) return 0;
    const [row] = await query(SNAPSHOT_SQL, [check.orgId, check.checkId]);
    // no longer a heartbeat (the kind of a check does not change, but a row may vanish): nothing to judge
    if (row === undefined) return 0;
    const parsed = Snapshot.parse(row);
    const snapshot: HeartbeatSnapshot = {
      config: parsed.config,
      sinceMs: parsed.since_at.getTime(),
      nowMs: parsed.now_at.getTime(),
      events: {
        ping: ms(parsed.last_ping),
        start: ms(parsed.last_start),
        finish: ms(parsed.last_finish),
        fail: ms(parsed.last_fail),
        firstStart: ms(parsed.first_start),
      },
    };
    const decision = decideHeartbeat(snapshot, check.intervalS * 1000);
    let written = 0;
    for (const write of decision.writes) written += await writeOnce(query, check, write.roundAt, write.result, snapshot.nowMs);
    await query(MOVE_SQL, [check.orgId, check.checkId, new Date(decision.nextAtMs)]);
    return written;
  }

  /** A check that could not be evaluated says so with a no_data result of the current period. */
  async #reportFailure(check: ClaimedCheck): Promise<void> {
    await this.#o.app.tenant(check.orgId, { timeoutMs: this.#scopeTimeoutMs }, async ({ query }) => {
      if ((await query(LOCK_SQL, [check.orgId, check.checkId])).length === 0) return;
      // the database's clock, like every other heartbeat time
      const [clock] = await query(CLOCK_SQL);
      const nowMs = z.date().parse(clock?.['now_at']).getTime();
      const period = Math.max(1_000, check.intervalS * 1000);
      await writeOnce(query, check, Math.floor(nowMs / period) * period, {
        outcome: 'no_data',
        latencyMs: null,
        status: null,
        error: 'heartbeat_evaluation_failed',
        payload: { v: 1, kind: 'heartbeat', outcome: 'no_data', judges_target: false, subject: 'agent', code: 'heartbeat_evaluation_failed' },
      }, nowMs);
    });
  }
}

/** Writes the result for every environment of the check that has none for this round. */
async function writeOnce(
  query: Scope<unknown>['query'],
  check: ClaimedCheck,
  roundAt: number,
  result: Pick<NewResult, 'outcome' | 'latencyMs' | 'status' | 'error' | 'payload'>,
  nowMs: number,
): Promise<number> {
  const envIds = (await query(ENVS_SQL, [check.orgId, check.checkId])).map((row) => String(row['id']));
  if (envIds.length === 0) return 0;
  const round = new Date(roundAt);
  const existing = new Set((await query(EXISTING_SQL, [check.checkId, envIds, HEARTBEAT_LOCATION, round])).map((row) => String(row['env_id'])));
  const rows: NewResult[] = envIds
    .filter((envId) => !existing.has(envId))
    .map((envId) => ({
      // a result is never older than its round (a fire judged by a clock a moment behind)
      time: new Date(Math.max(nowMs, roundAt)),
      checkId: check.checkId,
      envId,
      location: HEARTBEAT_LOCATION,
      roundAt: round,
      outcome: result.outcome,
      latencyMs: result.latencyMs,
      status: result.status,
      error: result.error,
      payload: result.payload,
    }));
  if (rows.length > 0) await insertResults(query, check.orgId, rows);
  return rows.length;
}
