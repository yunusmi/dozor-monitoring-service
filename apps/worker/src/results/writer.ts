// The result writer: one result per run key, written in the scope of the company through the view check_results_of_org, and the
// incident engine in the SAME transaction (T-050): the round of the result, its decision, the incidents, their events and outbox rows
// commit together with the result or not at all.
//
// The hypertable has no unique key (and cannot have a useful one), so a duplicate is refused here: the transaction locks the check's
// due row (FOR NO KEY UPDATE: writers of the same check wait for each other, the scheduler skips the row for that moment), looks for a
// result of the same environment, location and round, and inserts only when there is none. A check that was deleted has no due row:
// its result is dropped. The same lock makes the last result of a round see every other one, so it decides the round (a writer that
// did not wait could miss a result committed at the same moment, and the round would wait for its deadline).
//
// Round trips (T-222; the dev stand answers a statement in about 10 ms, so their number is the cost of a result): the lock, the company
// row and the check in one statement; the duplicate test, the insert, the round of the result (planned by the engine) and the cursor in
// the next one (it must start after the lock, to see what the writer it waited for committed); then the engine (incidents/engine.ts
// afterStored). Every round trip here is made while the due row is held, and the other location of the same round waits for all of them.
// writer.statements.integration.ts counts them. T-287 adds one statement per stored result: its realtime events (check.result, and
// service.state after an incident change, which reads the state first: one more), outbox rows in the same transaction (realtime.ts).
//
// A conflict of the engine (a row changed by another transaction since it was read) rolls everything back, the result too, and the
// whole transaction runs again (incidents/conflict.ts). The price of the one transaction: an engine error that repeats on every attempt
// (a defect, a broken row that throws) drops the result after the job's retries; it is logged as incident.engine_gave_up.
import type { AppDatabase } from '@dozor/database/client';
import type { NewResult } from '@dozor/database/models/ops';
import { asConflict, retryOnConflict } from '../incidents/conflict.ts';
import { type EngineReport, IncidentEngine } from '../incidents/engine.ts';
import { lockForResult, RESULT_LOOKBACK_MS, type RoundToCreate, type StoredResult, storeResultOnce } from '../incidents/store.ts';
import type { RunJob } from '../jobs/job.ts';
import type { Logger } from '../logger.ts';
import { silentLogger } from '../logger.ts';
import type { RunResult } from '../runner/runner.ts';
import { incidentsChanged, writeResultEvents } from './realtime.ts';

const MAX_ERROR = 1000;
const MAX_LATENCY = 600_000;
// The table bounds the jsonb text (65536 bytes), which has a space after every colon and comma: at most 1.5 times the compact JSON.
const MAX_PAYLOAD_BYTES = 40_000;

export type WriteOutcome = 'written' | 'duplicate' | 'gone';

const EXISTS_SQL = `SELECT 1 AS found FROM check_results_of_org
  WHERE check_id = $1 AND env_id = $2 AND location = $3 AND round_at = $4 AND time >= $5 LIMIT 1`;

export interface WriterOptions {
  readonly scopeTimeoutMs?: number;
  /** The incident engine; null only where a test stores results without incidents. Default: the engine with the interim parameters. */
  readonly engine?: IncidentEngine | null;
  readonly logger?: Logger;
  /** Processing clock of the engine (core/incidents `at`). */
  readonly now?: () => number;
  /** Realtime events of each stored result (results/realtime.ts, T-287); default true. */
  readonly realtime?: boolean;
}

export class ResultWriter {
  readonly #db: AppDatabase<unknown>;
  readonly #scopeTimeoutMs: number;
  readonly #engine: IncidentEngine | null;
  readonly #logger: Logger;
  readonly #now: () => number;
  readonly #realtime: boolean;

  constructor(db: AppDatabase<unknown>, options: WriterOptions = {}) {
    this.#db = db;
    this.#scopeTimeoutMs = options.scopeTimeoutMs ?? 10_000;
    this.#logger = options.logger ?? silentLogger;
    this.#engine = options.engine === undefined ? new IncidentEngine({ logger: this.#logger }) : options.engine;
    this.#now = options.now ?? Date.now;
    this.#realtime = options.realtime ?? true;
  }

  /** True when the run of this job already has its result (a redelivered or repeated job is acknowledged without running). */
  async exists(job: RunJob): Promise<boolean> {
    return this.#db.tenant(
      job.orgId,
      { timeoutMs: this.#scopeTimeoutMs },
      async ({ query }) => (await query(EXISTS_SQL, existsParams(job))).length > 0,
    );
  }

  /** Writes the result of the run once, and runs the incident engine on it. `at` is when the run started. */
  async write(job: RunJob, result: RunResult, at: Date): Promise<WriteOutcome> {
    const row = toRow(job, result, at);
    const engine = { failed: false };
    try {
      return await this.#write(job, row, engine);
    } catch (error) {
      // The result is not stored either (one transaction): the consumer retries the job, a deterministic failure drops the result.
      // Only a failure of the engine is reported here; anything else is the consumer's run.failed.
      if (engine.failed || asConflict(error) !== null) {
        this.#logger.error('incident.engine_gave_up', error, { checkId: job.checkId, envId: job.envId });
      }
      throw error;
    }
  }

  #write(job: RunJob, row: NewResult, engine: { failed: boolean }): Promise<WriteOutcome> {
    return retryOnConflict(
      () =>
        this.#db.tenant(job.orgId, { timeoutMs: this.#scopeTimeoutMs }, async ({ query }): Promise<WriteOutcome> => {
          const lock = await lockForResult(query, job.orgId, job.checkId);
          if (!lock.due) return 'gone';
          const scope = { query, orgId: job.orgId };
          const now = this.#now();
          engine.failed = false;
          let plan: RoundToCreate | null;
          try {
            plan = this.#engine === null ? null : await this.#engine.roundPlan(scope, lock, { roundAt: job.slotAt }, now);
          } catch (error) {
            engine.failed = true;
            throw error;
          }
          let stored: StoredResult;
          try {
            stored = await storeResultOnce(query, job.orgId, row, new Date(job.slotAt - RESULT_LOOKBACK_MS), plan);
          } catch (error) {
            // The statement also creates the round of the engine: its failure is reported as the engine's, as createRound's was.
            engine.failed = plan !== null;
            throw error;
          }
          if (!stored.inserted) return 'duplicate';
          let report: EngineReport | undefined;
          try {
            report = await this.#engine?.afterStored(
              scope,
              { lock, stored, planned: plan !== null },
              { checkId: job.checkId, envId: job.envId, roundAt: job.slotAt },
              now,
            );
          } catch (error) {
            engine.failed = true;
            throw error;
          }
          if (this.#realtime) {
            await writeResultEvents(query, this.#logger, {
              orgId: job.orgId,
              row,
              serviceId: lock.check?.serviceId ?? null,
              incidentsChanged: incidentsChanged(report),
              decidedAt: now,
            });
          }
          return 'written';
        }),
      (conflict, attempt) => this.#logger.info('incident.conflict_retry', { reason: conflict.reason, attempt }),
    );
  }
}

function existsParams(job: RunJob): unknown[] {
  return [job.checkId, job.envId, job.location, new Date(job.slotAt), new Date(job.slotAt - RESULT_LOOKBACK_MS)];
}

/** The row of a result, bounded to what the table accepts: a runner never makes a job fail for ever on a CHECK constraint. */
export function toRow(job: RunJob, result: RunResult, at: Date): NewResult {
  const latency =
    result.latencyMs === null || !Number.isFinite(result.latencyMs)
      ? null
      : Math.min(Math.max(Math.round(result.latencyMs), 0), MAX_LATENCY);
  const status =
    result.status !== null && Number.isInteger(result.status) && Math.abs(result.status) <= 2_147_483_647 ? result.status : null;
  const error = result.error === null ? null : [...result.error].slice(0, MAX_ERROR).join('');
  const payload =
    result.payload !== null && Buffer.byteLength(JSON.stringify(result.payload), 'utf8') <= MAX_PAYLOAD_BYTES
      ? result.payload
      : null;
  return {
    time: at,
    checkId: job.checkId,
    envId: job.envId,
    location: job.location,
    roundAt: new Date(job.slotAt),
    outcome: result.outcome,
    latencyMs: latency,
    status,
    error,
    payload,
  };
}
