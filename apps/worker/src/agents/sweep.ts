// The agent offline sweep (T-216). The API process that holds the WebSocket of an agent judges it offline after 60 s without a frame
// (apps/api/src/modules/agents session.ts -> store.ts markOffline). When that process dies nobody would: this sweep is the judge of last
// resort, with no leader, like the other sweeps of the worker:
//  1. select: dozor_system finds agents still `online` whose last_seen_at is older than lostAfterMs + graceMs, in all companies; it reads
//     their keys only (org_id, id), page by page over (org_id, id) so an agent that keeps failing never starves the others;
//  2. judge: each agent in the scope of its company (dozor_app, RLS), in ONE transaction, exactly as the API does: the agent row locked
//     FOR NO KEY UPDATE and judged again (status and last_seen_at under the lock), then marked offline, one incident per live environment
//     (none in an archived one, T-238: filtered in SQL, and read again by the insert under the company row lock; core decideAgentOffline; the company row locked FOR NO KEY UPDATE for the incident number inside IncidentStore.insertIncident),
//     and one no_data result per check and environment of the agent, and (T-287) one realtime `agent.status offline` outbox row for the
//     panel (notifier/realtime), so the event exists exactly when the judgement commits; (T-378) every incident it opens also writes
//     its `incident.opened` in the statement of the insert.
// The API and every worker instance take the same agent row lock first and re-read the status under it: whoever comes second finds the
// agent offline and does nothing, so there is never a second incident (the unique index one_open_per_agent is the last guard).
// Every agent is judged on its own: a throw is logged and the others go on; the agent stays online and is judged again next tick.
import type { WsServerEvent } from '@dozor/contracts/ws';
import { uuidv7, type AppDatabase, type Scope, type SystemDatabase } from '@dozor/database/client';
import { insertResults, MAX_RESULTS_PER_INSERT, type NewResult } from '@dozor/database/models/ops';
import { z } from 'zod';
import { notificationsOf } from '../incidents/notifications.ts';
import { NO_GAP, type OpeningPolicy, openingPolicy } from '../incidents/policy.ts';
import { INCIDENT_COLUMNS, toIncident } from '../incidents/rows.ts';
import { IncidentStore } from '../incidents/store.ts';
import type { Logger } from '../logger.ts';
import { writeRealtimeHints } from '../notifier/realtime/write.ts';
import { AGENT_CHECKS_SQL, AGENT_LOCK_SQL, AGENT_MARK_OFFLINE_SQL, AGENT_OFFLINE_TITLE, agentLocation, agentOpenIncidentsSql } from '@dozor/core/agents';
import {
  type AgentKey,
  agentRef,
  FIRST_KEY,
  judgeLocked,
  noDataResults,
  parseChecks,
  parseSelected,
  planOffline,
  SELECT_SQL,
  selectionValues,
  silentAfterMs,
} from './offline.ts';
import { type AgentOfflineParams, INTERIM_AGENT_OFFLINE_PARAMS } from './params.ts';

export interface AgentOfflineSweepOptions {
  readonly system: SystemDatabase<unknown>;
  readonly app: AppDatabase<unknown>;
  readonly logger: Logger;
  /** Default INTERIM_AGENT_OFFLINE_PARAMS (Q-94). */
  readonly params?: AgentOfflineParams;
  readonly tickMs?: number;
  /** Agents selected per page. */
  readonly pageSize?: number;
  readonly maxPagesPerTick?: number;
  readonly scopeTimeoutMs?: number;
  /** Ids of new incidents and their events (tests). */
  readonly newId?: () => string;
}

export type JudgeOutcome =
  | { readonly status: 'skipped'; readonly reason: 'gone' | 'not_online' | 'never_seen' | 'fresh' }
  | { readonly status: 'offline'; readonly opened: number; readonly noData: number };

export interface AgentSweepReport {
  readonly selected: number;
  readonly offline: number;
  readonly opened: number;
  readonly skipped: number;
  readonly failed: number;
}

// Read after the lock: a judgement that waited for the API's transaction uses the time it really judges at.
const CLOCK_SQL = "SELECT date_trunc('milliseconds', statement_timestamp()) AS now_at";

type Query = Scope<unknown>['query'];

/**
 * The realtime event of an offline judgement, the shape the API sends for its own (apps/api agents/module.ts AGENT_STATUS): company-wide
 * (env_id null), `at` the time of the judgement.
 */
export function agentOfflineEvent(agent: AgentKey, at: number): WsServerEvent {
  return { type: 'agent.status', org_id: agent.orgId, env_id: null, at: new Date(at).toISOString(), data: { agent_id: agent.id, status: 'offline' } };
}

/** $1 company, $2 environment ids: those of them that are live (not archived) environments of the company. */
export const LIVE_ENVS_SQL = 'SELECT id FROM environments WHERE org_id = $1 AND id = ANY ($2::uuid[]) AND archived_at IS NULL';

/**
 * The ids of `envIds` that are live environments of the company, in their order (Q-65, T-238: an archived environment grants nothing,
 * so the agent gets no offline incident and no admins copy there). Filtered in SQL; an id the database does not return is left out.
 */
export async function liveEnvIds(query: Query, orgId: string, envIds: readonly string[]): Promise<string[]> {
  if (envIds.length === 0) return [];
  const live = new Set((await query(LIVE_ENVS_SQL, [orgId, envIds])).map((row) => String(row['id']).toLowerCase()));
  return envIds.filter((id) => live.has(id.toLowerCase()));
}

/**
 * The no_data results of an agent, in statements of at most MAX_RESULTS_PER_INSERT rows (resultsInsert refuses more): an agent with
 * more (check, environment) pairs than one statement takes must still go offline, not roll back and stay online for ever.
 */
export async function writeResults(query: Query, orgId: string, results: readonly NewResult[]): Promise<number> {
  let statements = 0;
  for (let i = 0; i < results.length; i += MAX_RESULTS_PER_INSERT) {
    await insertResults(query, orgId, results.slice(i, i + MAX_RESULTS_PER_INSERT));
    statements += 1;
  }
  return statements;
}

export class AgentOfflineSweep {
  readonly #o: AgentOfflineSweepOptions;
  readonly #params: AgentOfflineParams;
  readonly #silentMs: number;
  readonly #tickMs: number;
  readonly #scopeTimeoutMs: number;
  readonly #newId: () => string;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;
  #stopped = true;
  #stopRequested = false;

  constructor(options: AgentOfflineSweepOptions) {
    this.#o = options;
    this.#params = options.params ?? INTERIM_AGENT_OFFLINE_PARAMS;
    this.#silentMs = silentAfterMs(this.#params);
    this.#tickMs = options.tickMs ?? 5_000;
    this.#scopeTimeoutMs = options.scopeTimeoutMs ?? 10_000;
    this.#newId = options.newId ?? uuidv7;
  }

  /** Ticks every `tickMs` until `stop`; a failed tick is logged and the next one tries again. */
  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#stopRequested = false;
    const loop = (): void => {
      if (this.#stopped) return;
      this.#running = this.tick()
        .catch((error: unknown) => this.#o.logger.error('agent.offline_tick_failed', error))
        .finally(() => {
          this.#running = null;
          if (!this.#stopped) this.#timer = setTimeout(loop, this.#tickMs);
        });
    };
    loop();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#stopRequested = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  async tick(): Promise<AgentSweepReport> {
    const pageSize = this.#o.pageSize ?? 100;
    let after = FIRST_KEY;
    let selected = 0;
    let offline = 0;
    let opened = 0;
    let skipped = 0;
    let failed = 0;
    for (let page = 0; page < (this.#o.maxPagesPerTick ?? 10) && !this.#stopRequested; page += 1) {
      const agents = await this.select(after, pageSize);
      selected += agents.length;
      for (const agent of agents) {
        if (this.#stopRequested) break;
        const outcome = await this.judgeLogged(agent);
        if (outcome === 'failed') failed += 1;
        else if (outcome.status === 'skipped') skipped += 1;
        else {
          offline += 1;
          opened += outcome.opened;
        }
      }
      const last = agents.at(-1);
      if (last === undefined || agents.length < pageSize) break;
      after = last;
    }
    return { selected, offline, opened, skipped, failed };
  }

  /** One page of agents online but silent too long, after the key `after` (dozor_system, keys only). */
  async select(after: AgentKey, pageSize: number): Promise<AgentKey[]> {
    const values = selectionValues(this.#silentMs, after, pageSize);
    return this.#o.system.system(async ({ query }) => parseSelected(await query(SELECT_SQL, values)), { timeoutMs: this.#scopeTimeoutMs });
  }

  async judgeLogged(agent: AgentKey): Promise<JudgeOutcome | 'failed'> {
    try {
      return await this.judge(agent);
    } catch (error) {
      this.#o.logger.error('agent.offline_failed', error, { orgId: agent.orgId, agentId: agent.id });
      return 'failed';
    }
  }

  /** The offline decision of one agent in the scope of its company, in one transaction (see the top of the file). */
  async judge(agent: AgentKey): Promise<JudgeOutcome> {
    const outcome = await this.#o.app.tenant(agent.orgId, { timeoutMs: this.#scopeTimeoutMs }, (scope) => this.#judge(scope, agent));
    if (outcome.status === 'offline') {
      this.#o.logger.info('agent.offline', { orgId: agent.orgId, agentId: agent.id, opened: outcome.opened, noData: outcome.noData });
    }
    return outcome;
  }

  async #judge(scope: Scope<unknown>, agent: AgentKey): Promise<JudgeOutcome> {
    const { query } = scope;
    const [row] = await query(AGENT_LOCK_SQL, [agent.orgId, agent.id]);
    const [clock] = await query(CLOCK_SQL);
    const now = z.date().parse(clock?.['now_at']).getTime();
    const locked = judgeLocked(row, now, this.#silentMs);
    if (locked.kind === 'skip') return { status: 'skipped', reason: locked.reason };
    // Only the live environments of the agent (Q-65, T-238): an archived one gets no offline incident; the agent still goes offline.
    const judged = { ...locked, envIds: await liveEnvIds(query, agent.orgId, locked.envIds) };
    const store = new IncidentStore(query, agent.orgId, this.#newId);
    const checks = parseChecks(await query(AGENT_CHECKS_SQL, [agent.orgId, agentLocation(agent.id), judged.envIds]));
    const windows = await store.windows(now);
    const open = (await query(agentOpenIncidentsSql(INCIDENT_COLUMNS), [agent.orgId, agent.id])).map(toIncident);
    // Q-94 interim: an agent incident is bound to no service or check kind, so it gets the copy of the admins of its environment
    // (Q-40), as in the API. The wait after step 0 is the same for every copy of the admins (one level, no repeat).
    const policies = new Map<string, OpeningPolicy>();
    for (const envId of judged.envIds) policies.set(envId, openingPolicy(null, await store.admins(envId)));
    const plan = planOffline({
      at: now,
      agent: agentRef(agent.id, judged.lastSeenAt, judged.envIds, checks),
      openIncidents: open,
      maintenanceWindows: windows,
      newIncidentIds: new Map(judged.envIds.map((envId) => [envId, this.#newId()] as const)),
      escalation: policies.get(judged.envIds[0] ?? '')?.gap ?? NO_GAP,
      params: this.#params,
    });
    // core judges by > 60 s; the sweep only selected agents silent longer than that, so this is a broken clock, never a judgement
    if (plan.status === 'online') return { status: 'skipped', reason: 'fresh' };
    if (plan.warnings.length > 0) this.#o.logger.warn('agent.offline_warnings', { orgId: agent.orgId, agentId: agent.id, warnings: plan.warnings });
    await query(AGENT_MARK_OFFLINE_SQL, [agent.orgId, agent.id]);
    let opened = 0;
    for (const env of plan.envs) {
      if (env.action !== 'open') continue;
      const policy = policies.get(env.envId);
      if (policy === undefined) throw new RangeError('core opened an incident in an environment the agent does not have');
      const i = env.incident;
      // null: the environment was archived after the read above (the insert reads it again under the company row lock): nothing is written.
      // T-378: the insert also writes the panel's incident.opened (its environment, its number, the judgement time) in its statement.
      const stamp = { at: now, logger: this.#o.logger };
      if ((await store.insertIncident({ incident: i, title: AGENT_OFFLINE_TITLE, policy }, stamp)) === null) {
        this.#o.logger.info('incident.open_refused', { orgId: agent.orgId, agentId: agent.id, envId: i.envId, reason: 'archived' });
        continue;
      }
      await store.appendEvents(i.id, env.events);
      await store.notify(
        notificationsOf({ incidentId: i.id, envId: i.envId, severity: i.severity, events: env.events, stamp: { planBase: i.planBase, at: true } }, (reason) =>
          this.#o.logger.warn('incident.unknown_notify_reason', { reason }),
        ),
      );
      opened += 1;
    }
    const results = noDataResults(agent.id, checks, now);
    await writeResults(query, agent.orgId, results);
    // T-287: the panel hears of it through the outbox, in this transaction: exactly one event per judgement, and only if it commits.
    // The time is the judgement's (the database clock, as stored in the incidents and the no_data results).
    await writeRealtimeHints(query, agent.orgId, [agentOfflineEvent(agent, now)], this.#o.logger);
    return { status: 'offline', opened, noData: results.length };
  }
}
