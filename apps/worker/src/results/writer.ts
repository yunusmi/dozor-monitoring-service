// The result writer: one result per run key, written in the scope of the company through the view check_results_of_org.
//
// The hypertable has no unique key (and cannot have a useful one), so a duplicate is refused here: the transaction locks the check's
// due row (FOR NO KEY UPDATE: writers of the same check wait for each other, the scheduler skips the row for that moment), looks for a
// result of the same environment, location and round, and inserts only when there is none. A check that was deleted has no due row:
// its result is dropped.
import type { AppDatabase } from '@dozor/database/client';
import { insertResults, type NewResult } from '@dozor/database/models/ops';
import type { RunJob } from '../jobs/job.ts';
import type { RunResult } from '../runner/runner.ts';

/** A copy of the same run is found when its result is younger than this before the slot (clocks of two hosts differ a little). */
const LOOKBACK_MS = 5 * 60_000;
const MAX_ERROR = 1000;
const MAX_LATENCY = 600_000;
// The table bounds the jsonb text (65536 bytes), which has a space after every colon and comma: at most 1.5 times the compact JSON.
const MAX_PAYLOAD_BYTES = 40_000;

export type WriteOutcome = 'written' | 'duplicate' | 'gone';

const LOCK_SQL = 'SELECT 1 AS found FROM check_due WHERE org_id = $1 AND check_id = $2 FOR NO KEY UPDATE';
const EXISTS_SQL = `SELECT 1 AS found FROM check_results_of_org
  WHERE check_id = $1 AND env_id = $2 AND location = $3 AND round_at = $4 AND time >= $5 LIMIT 1`;

export class ResultWriter {
  readonly #db: AppDatabase<unknown>;
  readonly #scopeTimeoutMs: number;

  constructor(db: AppDatabase<unknown>, scopeTimeoutMs = 10_000) {
    this.#db = db;
    this.#scopeTimeoutMs = scopeTimeoutMs;
  }

  /** True when the run of this job already has its result (a redelivered or repeated job is acknowledged without running). */
  async exists(job: RunJob): Promise<boolean> {
    return this.#db.tenant(
      job.orgId,
      { timeoutMs: this.#scopeTimeoutMs },
      async ({ query }) => (await query(EXISTS_SQL, existsParams(job))).length > 0,
    );
  }

  /** Writes the result of the run once. `at` is when the run started. */
  async write(job: RunJob, result: RunResult, at: Date): Promise<WriteOutcome> {
    const row = toRow(job, result, at);
    return this.#db.tenant(job.orgId, { timeoutMs: this.#scopeTimeoutMs }, async ({ query }): Promise<WriteOutcome> => {
      if ((await query(LOCK_SQL, [job.orgId, job.checkId])).length === 0) return 'gone';
      if ((await query(EXISTS_SQL, existsParams(job))).length > 0) return 'duplicate';
      await insertResults(query, job.orgId, [row]);
      return 'written';
    });
  }
}

function existsParams(job: RunJob): unknown[] {
  return [job.checkId, job.envId, job.location, new Date(job.slotAt), new Date(job.slotAt - LOOKBACK_MS)];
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
