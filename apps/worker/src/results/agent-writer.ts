// The writer of agent results (T-215): one result of an agent, handed over by the API through dozor.agent.results (jobs/agent-result.ts),
// stored once and given to the incident engine in the SAME transaction, like a cloud result (results/writer.ts, T-050). The rules of
// storing are those the API applied before T-215 (apps/api agents/store.ts writeResult):
//
//  1. The company is not taken from the message alone. In the tenant scope of the message's org_id, the agent row must exist (agents
//     has RLS and the statement names org_id), and the check must run from that agent (`agent:<id>` in run_from), in an environment of
//     the agent and of the check, enabled and not archived. A message naming another company's agent or check finds no row and is
//     dropped as not_assigned: a message cannot write into a company its agent does not belong to.
//  2. The check's due row is locked (lockForResult, FOR NO KEY UPDATE, then the company row FOR KEY SHARE): writers of one check (cloud
//     locations, agents, the round sweep) wait for each other. A check the scheduler has not seeded yet gets its first due time.
//  3. The same run (check, environment, agent location, time = at) stored already is a duplicate: a redelivered message, or a result the
//     agent sent again after a lost pong. It is looked up by its time, whatever its round: the interval of the check may have changed
//     between the two copies, so the round of the copy may differ (review M1).
//  4. The round of the result is the point of the check's grid at or before `at` (the cloud scheduler's grid), so agent and cloud
//     results of a check meet in one round. storeResultOnce inserts it unless a result of the same environment, location and round is
//     there; when one is, this is a second run of the round (check.run_now): stored with round_at NULL, never given to the engine.
//  5. The engine runs on it (roundPlan before the insert, afterStored after it). A conflict rolls everything back and runs the whole
//     transaction again; anything else is thrown to the consumer, which retries and finally dead-letters the message.
//  6. (T-287) A stored result (written or extra_run) writes its realtime events in the same transaction (realtime.ts).
//
// De-duplication needs no unique index: every writer of a check holds its due row while it looks and inserts, so two copies of the
// same result are never inserted side by side.
import { nextRunAt } from '@dozor/core/checks';
import type { AppDatabase } from '@dozor/database/client';
import type { JsonObject } from '@dozor/database/models/core';
import { insertResults, type NewResult } from '@dozor/database/models/ops';
import { agentLocation } from '@dozor/core/agents';
import { asConflict, retryOnConflict } from '../incidents/conflict.ts';
import { type EngineReport, IncidentEngine } from '../incidents/engine.ts';
import { lockForResult, type Query, RESULT_LOOKBACK_MS, type ResultLock, type RoundToCreate, type StoredResult, storeResultOnce } from '../incidents/store.ts';
import type { AgentResult } from '../jobs/agent-result.ts';
import { MAX_PAYLOAD_BYTES } from '../jobs/agent-result.ts';
import type { Logger } from '../logger.ts';
import { silentLogger } from '../logger.ts';
import { gridAtOrBefore } from '../schedule/slots.ts';
import { incidentsChanged, writeResultEvents } from './realtime.ts';

import { missingComparison, UPDATE_AGENT } from '@dozor/core/checks';

export type AgentWriteOutcome =
  | 'written'
  /** The same run (check, environment, agent, at) is stored already. */
  | 'duplicate'
  /** Another run of the same round is stored already: this one is kept outside the round, the engine is not asked. */
  | 'extra_run'
  /** Not a check of this agent in this environment (any more), or the agent, check or company is gone: dropped. */
  | 'not_assigned';

const ASSIGNED_SQL = `SELECT c.interval_s, c.config FROM agents a
  JOIN checks c ON c.org_id = a.org_id AND c.id = $2
  JOIN service_envs se ON se.org_id = c.org_id AND se.service_id = c.service_id AND se.env_id = $4 AND se.enabled
  JOIN environments e ON e.org_id = se.org_id AND e.id = se.env_id AND e.archived_at IS NULL
 WHERE a.org_id = $1 AND a.id = $3 AND c.kind <> 'heartbeat' AND $5 = ANY (c.run_from) AND $4 = ANY (a.env_ids)
   AND (c.env_ids IS NULL OR $4 = ANY (c.env_ids))`;

const SEED_SQL = 'INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING';

const SAME_RUN_SQL = `SELECT 1 AS found FROM check_results_of_org
  WHERE check_id = $1 AND env_id = $2 AND location = $3 AND time = $4 LIMIT 1`;

export interface AgentWriterOptions {
  readonly scopeTimeoutMs?: number;
  /** The incident engine; null only where a test stores results without incidents. Default: the engine with the interim parameters. */
  readonly engine?: IncidentEngine | null;
  readonly logger?: Logger;
  /** Processing clock of the engine (core/incidents `at`). */
  readonly now?: () => number;
  /** Realtime events of each stored result (results/realtime.ts, T-287); default true. */
  readonly realtime?: boolean;
}

/** Time the database has to answer the probe of `answers`. */
export const PROBE_TIMEOUT_MS = 2_000;

export class AgentResultWriter {
  readonly #db: AppDatabase<unknown>;
  readonly #scopeTimeoutMs: number;
  readonly #engine: IncidentEngine | null;
  readonly #logger: Logger;
  readonly #now: () => number;
  readonly #realtime: boolean;

  constructor(db: AppDatabase<unknown>, options: AgentWriterOptions = {}) {
    this.#db = db;
    this.#scopeTimeoutMs = options.scopeTimeoutMs ?? 10_000;
    this.#logger = options.logger ?? silentLogger;
    this.#engine = options.engine === undefined ? new IncidentEngine({ logger: this.#logger }) : options.engine;
    this.#now = options.now ?? Date.now;
    this.#realtime = options.realtime ?? true;
  }

  /**
   * True when the database answers a trivial statement within `timeoutMs` (default PROBE_TIMEOUT_MS), in a scope of the company: it tells
   * a write that was slow against a live database from a database that cannot be reached. Never throws.
   */
  async answers(orgId: string, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    // The scope's own timeout starts after a connection was acquired: the race also bounds the wait for the pool.
    const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), timeoutMs)));
    const probe = this.#db.tenant(orgId, { timeoutMs: Math.min(timeoutMs, this.#scopeTimeoutMs) }, async ({ query }) => query('SELECT 1 AS one')).then(
      () => true,
      () => false,
    );
    try {
      return await Promise.race([probe, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Stores the result once and runs the engine on it, in one transaction. Throws when that transaction fails (the consumer retries). */
  async write(result: AgentResult): Promise<AgentWriteOutcome> {
    const engine = { failed: false };
    try {
      return await retryOnConflict(
        () => this.#db.tenant(result.org_id, { timeoutMs: this.#scopeTimeoutMs }, ({ query }) => this.#write(query, result, engine)),
        (conflict, attempt) => this.#logger.info('incident.conflict_retry', { reason: conflict.reason, attempt }),
      );
    } catch (error) {
      if (engine.failed || asConflict(error) !== null) {
        this.#logger.error('incident.engine_gave_up', error, { checkId: result.check_id, envId: result.env_id });
      }
      throw error;
    }
  }

  async #write(query: Query, result: AgentResult, engine: { failed: boolean }): Promise<AgentWriteOutcome> {
    const orgId = result.org_id;
    const location = agentLocation(result.agent_id);
    const [assigned] = await query(ASSIGNED_SQL, [orgId, result.check_id, result.agent_id, result.env_id, location]);
    if (assigned === undefined) return 'not_assigned';
    const now = this.#now();
    let lock = await lockForResult(query, orgId, result.check_id);
    if (!lock.due) {
      await query(SEED_SQL, [orgId, result.check_id, new Date(nextRunAt(result.check_id, Number(assigned['interval_s']), now))]);
      lock = await lockForResult(query, orgId, result.check_id);
    }
    const check = lock.check;
    if (!lock.due || !lock.company || check === null) return 'not_assigned';
    // After the lock: a copy committed by a writer this one waited for is seen.
    if ((await query(SAME_RUN_SQL, [result.check_id, result.env_id, location, new Date(result.at)])).length > 0) return 'duplicate';
    const roundAt = gridAtOrBefore(result.check_id, check.intervalS, result.at);
    const scope = { query, orgId };
    engine.failed = false;
    let plan: RoundToCreate | null;
    try {
      plan = this.#engine === null ? null : await this.#engine.roundPlan(scope, lock, { roundAt }, now);
    } catch (error) {
      engine.failed = true;
      throw error;
    }
    const row = toRow(result, location, roundAt, assigned['config']);
    let stored: StoredResult;
    try {
      stored = await storeResultOnce(query, orgId, row, new Date(roundAt - RESULT_LOOKBACK_MS), plan);
    } catch (error) {
      engine.failed = plan !== null;
      throw error;
    }
    if (!stored.inserted) {
      // Another run of this round is stored (the same run was ruled out above): kept outside the round.
      const extra = { ...row, roundAt: null };
      await insertResults(query, orgId, [extra]);
      // A stored result like any other for the panel (a run_now shows), with no engine decision behind it.
      if (this.#realtime) await writeResultEvents(query, this.#logger, { orgId, row: extra, serviceId: check.serviceId, incidentsChanged: false, decidedAt: now });
      return 'extra_run';
    }
    const report = await this.#afterStored(scope, lock, stored, plan !== null, { checkId: result.check_id, envId: result.env_id, roundAt }, now, engine);
    if (this.#realtime) {
      await writeResultEvents(query, this.#logger, { orgId, row, serviceId: check.serviceId, incidentsChanged: incidentsChanged(report), decidedAt: now });
    }
    return 'written';
  }

  async #afterStored(
    scope: { readonly query: Query; readonly orgId: string },
    lock: ResultLock,
    stored: StoredResult,
    planned: boolean,
    result: { readonly checkId: string; readonly envId: string; readonly roundAt: number },
    now: number,
    engine: { failed: boolean },
  ): Promise<EngineReport | undefined> {
    try {
      return await this.#engine?.afterStored(scope, { lock, stored, planned }, result, now);
    } catch (error) {
      engine.failed = true;
      throw error;
    }
  }
}

/** The row of a result, bounded again to what the table accepts (the API bounds it already; a message is not trusted to). */
export function toRow(result: AgentResult, location: string, roundAt: number, config?: unknown): NewResult {
  const stale = result.outcome === 'ok' && missingComparison(config, result.payload);
  return {
    time: new Date(result.at),
    checkId: result.check_id,
    envId: result.env_id,
    location,
    roundAt: new Date(roundAt),
    outcome: stale ? 'no_data' : result.outcome,
    latencyMs: result.latency_ms,
    status: result.status,
    error: stale ? UPDATE_AGENT : result.outcome === 'ok' || result.error === null ? null : [...result.error].slice(0, 1000).join(''),
    payload: stale ? { outcome: 'no_data', judges_target: false } : payloadOf(result.payload),
  };
}

function payloadOf(payload: AgentResult['payload']): JsonObject | null {
  if (payload === null) return null;
  const json = payload as JsonObject;
  if (Buffer.byteLength(JSON.stringify(json), 'utf8') <= MAX_PAYLOAD_BYTES) return json;
  const outcome = json['outcome'];
  return { ...(outcome === undefined ? {} : { outcome }), details_dropped: true };
}
