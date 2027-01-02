// Everything the gateway reads and writes, each call in ONE tenant scope of the agent's company (dozor_app, RLS): an agent never reads
// a row of another company, and every statement names the agent, so it never reads the checks or secrets of another agent.
import { randomUUID } from 'node:crypto';
import { CHECK_KINDS } from '@dozor/contracts/common';
import { AgentCheck, MAX_AGENT_CHECKS } from '@dozor/contracts/agent-protocol';
import { MAX_AGENT_RESULT_PAYLOAD_BYTES } from '@dozor/contracts/agents';
import { missingComparison, needsJsonBounds, nextRunAt, UPDATE_AGENT } from '@dozor/core/checks';
import { parseToken, verifyToken } from '@dozor/crypto/tokens';
import { findAgentByHash, type JsonObject } from '@dozor/database/models/core';
import { insertResults } from '@dozor/database/models/ops';
import type { ApiDatabase } from '../../app/index.ts';
import { hasOnlyIdentifierKeys } from './bounded-json.ts';
import { closeOnline, markOffline, type OfflineReport, type Query } from './incidents.ts';
import type { Discovery } from './discoveries.ts';
import { edgeKey, matchedServices, MAX_TRAFFIC_EDGES_PER_DISCOVERY, newTrafficEdges, TRAFFIC_DEP_ACTION, TRAFFIC_DEP_OBJECT, type TrafficEdge } from './traffic-deps.ts';
import type { AgentParams } from './params.ts';
import { agentLocation, readResult, type ResultMessage, roundOf } from './results.ts';

export interface AgentPrincipal {
  readonly agentId: string;
  readonly orgId: string;
}

/**
 * The incident engine as the result writer of the worker calls it (apps/worker/src/incidents/engine.ts IncidentEngine.afterResult): in
 * the transaction of the stored result, with the check's due row locked. DESIGN QUESTION (T-070 report): the engine lives in
 * apps/worker and the API cannot import it; until it moves to a package, the module is built with `engine: null` and agent results are
 * stored without rounds or incidents.
 */
export interface ResultEngine {
  afterResult(scope: { readonly query: Query; readonly orgId: string }, result: { readonly checkId: string; readonly envId: string; readonly roundAt: number }, now: number): Promise<unknown>;
}

/** `gone`: the agent was removed. `back_online`: it was offline (judged by another process) and its incidents were closed. */
export type SeenOutcome = 'gone' | 'seen' | 'back_online';

/** The outcome and the last_seen_at the call stored (epoch ms of the database clock; null when the agent is gone). */
export interface SeenResult {
  readonly outcome: SeenOutcome;
  readonly lastSeenAt: number | null;
}

export type WriteOutcome =
  | 'written'
  /** The same run (check, environment, agent, `at`) is stored already: a result sent again after a lost acknowledgement. */
  | 'duplicate'
  /** Another run of the same round is stored already: this one is kept outside the round (round_at NULL), the engine is not asked. */
  | 'extra_run'
  /** Not a check of this agent in this environment (any more): dropped. */
  | 'not_assigned'
  | 'at_in_future'
  | 'too_old';

/**
 * A discover.result: `written` (the agent's list replaced), `unchanged` (the same list is stored: only its times moved), `stale` (a list
 * of a newer connection of the agent is stored already: this one came over an older connection and is not stored), `gone` (the agent was
 * removed).
 */
export type DiscoveryOutcome = 'written' | 'unchanged' | 'stale' | 'gone';

/** Edges found by the agent (T-401): how many were written now, and whether pairs were left for a later list by the bound. */
export interface TrafficDepsOutcome {
  readonly written: number;
  readonly more: boolean;
}

const discoveryKey = (kind: unknown, host: unknown, port: unknown): string => `${String(kind)}\u0000${String(host)}\u0000${String(port)}`;

/** The table bounds the jsonb text (65,536 bytes, with a space after every colon and comma): the compact JSON stays below this. */
const MAX_PAYLOAD_BYTES = MAX_AGENT_RESULT_PAYLOAD_BYTES;
const RESULT_LOOKBACK_MS = 5 * 60_000;
/** The agent refuses a server message larger than this (apps/agent MAX_SERVER_MESSAGE_BYTES). */
export const MAX_SYNC_BYTES = 16 * 1024 * 1024;

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const KNOWN_KINDS: ReadonlySet<string> = new Set(CHECK_KINDS);

export interface ConfigSyncMessage {
  readonly type: 'config.sync';
  readonly checks: unknown[];
  readonly secrets_needed: { readonly name: string; readonly env_id: string | null }[];
}

export interface BuiltSync {
  readonly message: ConfigSyncMessage;
  readonly waitingForBounds?: boolean;
  /** Checks of the agent left out: their config does not pass the contract or has keys the agent's parser refuses. */
  readonly skipped: number;
}

/** Every `{secret: name}` in a config, at any depth (contracts SecretRef). */
export function secretNames(config: unknown, out: Set<string> = new Set(), depth = 0): Set<string> {
  if (depth > 32 || typeof config !== 'object' || config === null) return out;
  if (Array.isArray(config)) {
    for (const item of config) secretNames(item, out, depth + 1);
    return out;
  }
  for (const [key, value] of Object.entries(config)) {
    if (key === 'secret' && typeof value === 'string') out.add(value);
    else secretNames(value, out, depth + 1);
  }
  return out;
}

export interface AssignedRow {
  readonly checkId: string;
  readonly kind: string;
  readonly config: unknown;
  readonly intervalS: number;
  readonly timeoutMs: number;
  readonly envId: string;
  readonly baseUrl: string | null;
}

/** config.sync of the rows of ONE agent (pure): grouped by check, each check checked by the contract and by the agent's key rule. */
export function buildConfigSync(rows: readonly AssignedRow[]): BuiltSync {
  const byCheck = new Map<string, AssignedRow[]>();
  for (const row of rows) byCheck.set(row.checkId, [...(byCheck.get(row.checkId) ?? []), row]);
  const checks: unknown[] = [];
  const needed = new Map<string, { name: string; env_id: string | null }>();
  let skipped = 0;
  for (const [checkId, envRows] of [...byCheck].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const first = envRows[0];
    if (first === undefined) continue;
    const envIds = [...new Set(envRows.map((row) => row.envId))].sort();
    const candidate = {
      id: checkId,
      kind: first.kind,
      config: first.config,
      env_ids: envIds,
      targets: envIds.map((envId) => ({ env_id: envId, base_url: envRows.find((row) => row.envId === envId)?.baseUrl ?? null })),
      interval_s: first.intervalS,
      timeout_ms: first.timeoutMs,
    };
    const parsed = AgentCheck.safeParse(candidate);
    if (!KNOWN_KINDS.has(first.kind) || !parsed.success || !hasOnlyIdentifierKeys(parsed.data) || checks.length >= MAX_AGENT_CHECKS) {
      skipped += 1;
      continue;
    }
    checks.push(parsed.data);
    for (const name of [...secretNames(parsed.data.config)].sort()) {
      needed.set(`\u0000${name}`, { name, env_id: null });
      for (const envId of envIds) needed.set(`${envId}\u0000${name}`, { name, env_id: envId });
    }
  }
  return { message: { type: 'config.sync', checks, secrets_needed: [...needed.values()].slice(0, 5000) }, skipped };
}

const ASSIGNED_SQL = `SELECT c.id, c.kind, c.config, c.interval_s, c.timeout_ms, se.env_id, se.base_url
  FROM checks c
  JOIN service_envs se ON se.org_id = c.org_id AND se.service_id = c.service_id AND se.enabled
  JOIN environments e ON e.org_id = se.org_id AND e.id = se.env_id AND e.archived_at IS NULL
  WHERE c.org_id = $1 AND c.kind <> 'heartbeat' AND $2 = ANY (c.run_from) AND se.env_id = ANY ($3::uuid[])
    AND (c.env_ids IS NULL OR se.env_id = ANY (c.env_ids))`;

export class AgentStore {
  constructor(
    private readonly db: ApiDatabase,
    private readonly params: AgentParams,
    private readonly engine: ResultEngine | null,
  ) {}

  /**
   * The agent of an `Authorization: Bearer dz_agent_...` header, or null. Form and checksum first (no query), then the row by the
   * SHA-256 of the token (only the hash is stored), then the stored hash compared in constant time.
   */
  async authenticate(authorization: string | undefined): Promise<AgentPrincipal | null> {
    if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ') || authorization.length > 100) return null;
    const token = authorization.slice('Bearer '.length);
    const parsed = parseToken(token, 'agent');
    if (parsed === null) return null;
    const hit = await findAgentByHash(this.db, parsed.hash);
    if (hit === null) return null;
    return this.db.tenant(hit.orgId, async ({ models, transaction }) => {
      const row = await models.Agent.findOne({ where: { id: hit.agentId }, attributes: ['id', 'tokenHash'], transaction });
      return row !== null && verifyToken(token, 'agent', row.tokenHash) ? { agentId: row.id, orgId: hit.orgId } : null;
    });
  }

  /**
   * A connection was accepted: online, seen now, its address; its offline incidents close (core decideAgentOnline). The time of it all
   * is the clock of the database, taken by the UPDATE after the agent row is locked (T-246): it is last_seen_at, the `seenAt` and `at`
   * of the closing, and the `lastSeenAt` returned for the session, so no clock of an API process meets the one that opened the incident.
   * connected() and seen() both overwrite last_seen_at: under the row lock the statements are ordered, so the database time only grows
   * (unless the database clock itself steps back: last_seen_at then moves back too, retryInMs becomes about 60 s plus the step, and no
   * agent is judged offline falsely).
   * last_seen_at and the closing time are taken after the lock only because FOR NO KEY UPDATE is a separate, earlier statement: merged
   * into the UPDATE (or with a key column updated) statement_timestamp() would be the time before the lock wait, not after it.
   */
  async connected(agent: AgentPrincipal, ip: string | null): Promise<{ readonly wasOffline: boolean; readonly closed: number; readonly lastSeenAt: number } | null> {
    return this.db.tenant(agent.orgId, async ({ query }) => {
      const [row] = await query('SELECT status FROM agents WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [agent.orgId, agent.agentId]);
      if (row === undefined) return null;
      const [written] = await query("UPDATE agents SET status = 'online', last_seen_at = statement_timestamp(), ip = $3::inet WHERE org_id = $1 AND id = $2 RETURNING last_seen_at", [
        agent.orgId,
        agent.agentId,
        ip,
      ]);
      const at = storedTime(written);
      const closed = await closeOnline(query, agent.orgId, agent.agentId, at, at, this.params);
      return { wasOffline: row['status'] !== 'online', closed, lastSeenAt: at };
    });
  }

  /**
   * hello / heartbeat / a result: seen now by the clock of the database (see connected), and the version of hello. The row is locked
   * and its status read: an agent another process judged offline meanwhile comes back exactly as at a connection (its offline incidents
   * close), otherwise it would show online with its "unavailable" incidents open for ever (core opens none while one is open).
   */
  async seen(agent: AgentPrincipal, version?: string): Promise<SeenResult> {
    return this.db.tenant(agent.orgId, async ({ query }): Promise<SeenResult> => {
      const [row] = await query('SELECT status FROM agents WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [agent.orgId, agent.agentId]);
      if (row === undefined) return { outcome: 'gone', lastSeenAt: null };
      const [written] = await query(
        `UPDATE agents SET last_seen_at = statement_timestamp(), status = 'online', version = coalesce($3, version)
          WHERE org_id = $1 AND id = $2 RETURNING last_seen_at`,
        [agent.orgId, agent.agentId, version ?? null],
      );
      const at = storedTime(written);
      if (row['status'] === 'online') return { outcome: 'seen', lastSeenAt: at };
      await closeOnline(query, agent.orgId, agent.agentId, at, at, this.params);
      return { outcome: 'back_online', lastSeenAt: at };
    });
  }

  /** The config.sync of this agent: its checks in its environments, null when the agent is gone. */
  async configSync(agent: AgentPrincipal, jsonBounds: boolean | null = null): Promise<BuiltSync | null> {
    return this.db.tenant(agent.orgId, async ({ query }) => {
      const [row] = await query('SELECT env_ids FROM agents WHERE org_id = $1 AND id = $2', [agent.orgId, agent.agentId]);
      if (row === undefined) return null;
      const envIds = (Array.isArray(row['env_ids']) ? row['env_ids'] : []).map(str);
      const rows = await query(ASSIGNED_SQL, [agent.orgId, agentLocation(agent.agentId), envIds]);
      // Before hello, withhold these checks and their secrets. Only an explicit capability enables them.
      const blocked = new Set(jsonBounds === true ? [] : rows.filter((r) => r['kind'] === 'http' && needsJsonBounds(r['config'])));
      if (blocked.size > 0 && jsonBounds === false) {
        // Outside a round, like an offline agent. A resync or run-now must not flood the history.
        await query(
          `INSERT INTO check_results_of_org (time, org_id, check_id, env_id, location, round_at, outcome, error, payload)
           SELECT statement_timestamp(), $1, c.id, se.env_id, $2, NULL, 'no_data', $4, '{"outcome":"no_data","judges_target":false}'::jsonb
             FROM checks c JOIN service_envs se ON se.org_id = c.org_id AND se.service_id = c.service_id AND se.enabled
             JOIN environments e ON e.org_id = se.org_id AND e.id = se.env_id AND e.archived_at IS NULL
            WHERE c.org_id = $1 AND c.id = ANY ($5::uuid[]) AND $2 = ANY (c.run_from) AND se.env_id = ANY ($3::uuid[])
              AND (c.env_ids IS NULL OR se.env_id = ANY (c.env_ids))
              AND NOT EXISTS (SELECT 1 FROM check_results_of_org r WHERE r.check_id = c.id AND r.env_id = se.env_id
                AND r.location = $2 AND r.time >= statement_timestamp() - c.interval_s * interval '1 second')`,
          [agent.orgId, agentLocation(agent.agentId), envIds, UPDATE_AGENT, [...new Set([...blocked].map((r) => str(r['id'])))]],
        );
      }
      const built = buildConfigSync(
        rows.filter((r) => !blocked.has(r)).map((r) => ({
          checkId: str(r['id']),
          kind: str(r['kind']),
          config: r['config'],
          intervalS: Number(r['interval_s']),
          timeoutMs: Number(r['timeout_ms']),
          envId: str(r['env_id']),
          baseUrl: typeof r['base_url'] === 'string' ? r['base_url'] : null,
        })),
      );
      return blocked.size > 0 && jsonBounds === null ? { ...built, waitingForBounds: true } : built;
    });
  }

  /**
   * One result, once: in one transaction the assignment is checked (a check of this agent, in an environment of the agent and of the
   * check), the due row of the check locked (writers of one check wait for each other, as in the worker), a duplicate refused on
   * (check_id, env_id, location, at), the row inserted and the engine run on it. An engine error rolls the result back with it.
   */
  async writeResult(agent: AgentPrincipal, message: ResultMessage, receivedAt: number, droppedKeys: number): Promise<WriteOutcome> {
    const reading = readResult(message, receivedAt, { maxSkewMs: this.params.maxSkewMs, maxAgeMs: this.params.maxResultAgeMs });
    if (!reading.ok) return reading.reason;
    const result = reading.result;
    const checkId = message.check_id.toLowerCase();
    const envId = message.env_id.toLowerCase();
    const location = agentLocation(agent.agentId);
    return this.db.tenant(agent.orgId, async ({ query }): Promise<WriteOutcome> => {
      const [check] = await query(
        `SELECT c.interval_s, c.config FROM checks c
           JOIN agents a ON a.org_id = c.org_id AND a.id = $3
           JOIN service_envs se ON se.org_id = c.org_id AND se.service_id = c.service_id AND se.env_id = $4 AND se.enabled
           JOIN environments e ON e.org_id = se.org_id AND e.id = se.env_id AND e.archived_at IS NULL
          WHERE c.org_id = $1 AND c.id = $2 AND c.kind <> 'heartbeat' AND $5 = ANY (c.run_from) AND $4 = ANY (a.env_ids)
            AND (c.env_ids IS NULL OR $4 = ANY (c.env_ids))`,
        [agent.orgId, checkId, agent.agentId, envId, location],
      );
      if (check === undefined) return 'not_assigned';
      const intervalS = Number(check['interval_s']);
      if (!(await this.lockDue(query, agent.orgId, checkId, intervalS, receivedAt))) return 'not_assigned';
      const round = roundOf(checkId, intervalS, result.at);
      const existing = await query(
        `SELECT time FROM check_results_of_org WHERE check_id = $1 AND env_id = $2 AND location = $3 AND (time = $4 OR round_at = $5) AND time >= $6`,
        [checkId, envId, location, new Date(result.at), new Date(round), new Date(round - RESULT_LOOKBACK_MS)],
      );
      if (existing.some((row) => row['time'] instanceof Date && row['time'].getTime() === result.at)) return 'duplicate';
      const extra = existing.length > 0;
      const stale = result.outcome === 'ok' && missingComparison(check['config'], message.payload);
      await insertResults(query, agent.orgId, [
        {
          time: new Date(result.at),
          checkId,
          envId,
          location,
          roundAt: extra ? null : new Date(round),
          outcome: stale ? 'no_data' : result.outcome,
          latencyMs: result.latencyMs,
          status: result.status,
          error: stale ? UPDATE_AGENT : result.error,
          payload: stale ? { outcome: 'no_data', judges_target: false } : payloadOf(message.payload, droppedKeys, result.atFromAgent),
        },
      ]);
      if (extra) return 'extra_run';
      await this.engine?.afterResult({ query, orgId: agent.orgId }, { checkId, envId, roundAt: round }, receivedAt);
      return 'written';
    });
  }

  /** The due row of the check, locked; a check the scheduler has not seeded yet gets its first due time (the scheduler's grid). */
  private async lockDue(query: Query, orgId: string, checkId: string, intervalS: number, now: number): Promise<boolean> {
    const lock = 'SELECT 1 AS found FROM check_due WHERE org_id = $1 AND check_id = $2 FOR NO KEY UPDATE';
    if ((await query(lock, [orgId, checkId])).length > 0) return true;
    await query('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [orgId, checkId, new Date(nextRunAt(checkId, intervalS, now))]);
    return (await query(lock, [orgId, checkId])).length > 0;
  }

  /**
   * The agent's list of discovered services (T-252), replaced as a whole in one transaction: the agent row locked (FOR NO KEY UPDATE, as
   * connected() and seen(), so the writers of one agent are ordered), its old rows deleted, the new ones inserted, agents.discovered_at
   * set to the database clock. The protocol has no time or sequence for discover.result, so the order of lists is the order of
   * connections: `connectedAt` is the last_seen_at that connected() stored for the connection the list came over (database clock, rising
   * under the same lock). A list of an older connection than the stored one is `stale` and changes nothing (a write still in flight when
   * the agent reconnected); one of the same connection replaces it, so within a connection the later message wins (they are handled in
   * order). Two connections in the same millisecond, or a database clock that steps back, can let the older list win once; the agent sends
   * its list again after every reconnect until a pong acknowledges it, and every new agent process scans again.
   */
  async writeDiscoveries(agent: AgentPrincipal, items: readonly Discovery[], connectedAt: number): Promise<DiscoveryOutcome> {
    if (!Number.isFinite(connectedAt)) throw new RangeError('connectedAt is not a time');
    return this.db.tenant(agent.orgId, async ({ query }): Promise<DiscoveryOutcome> => {
      const [row] = await query('SELECT discovery_connected_at FROM agents WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [agent.orgId, agent.agentId]);
      if (row === undefined) return 'gone';
      const stored = row['discovery_connected_at'];
      if (stored instanceof Date && stored.getTime() > connectedAt) return 'stale';
      const [written] = await query(
        `UPDATE agents SET discovered_at = date_trunc('milliseconds', statement_timestamp()), discovery_connected_at = $3
          WHERE org_id = $1 AND id = $2 RETURNING discovered_at`,
        [agent.orgId, agent.agentId, new Date(connectedAt)],
      );
      const seenAt = written?.['discovered_at'];
      if (!(seenAt instanceof Date)) throw new RangeError('the database returned no discovered_at');
      // The same list again (a resend after a lost acknowledgement): read, not rewritten; its rows keep their seen_at.
      const old = await query('SELECT kind, host, port FROM agent_discoveries WHERE org_id = $1 AND agent_id = $2', [agent.orgId, agent.agentId]);
      if (old.length === items.length) {
        const keys = new Set(old.map((r) => discoveryKey(r['kind'], r['host'], r['port'])));
        if (keys.size === items.length && items.every((i) => keys.has(discoveryKey(i.kind, i.host, i.port)))) return 'unchanged';
      }
      await query('DELETE FROM agent_discoveries WHERE org_id = $1 AND agent_id = $2', [agent.orgId, agent.agentId]);
      if (items.length > 0) {
        await query(
          `INSERT INTO agent_discoveries (org_id, agent_id, kind, host, port, seen_at)
           SELECT $1, $2, e ->> 'kind', e ->> 'host', (e ->> 'port')::integer, $4 FROM jsonb_array_elements($3::jsonb) AS e`,
          [agent.orgId, agent.agentId, JSON.stringify(items.map(({ kind, host, port }) => ({ kind, host, port }))), seenAt],
        );
      }
      return 'written';
    });
  }

  /**
   * Dependencies found by the agent (T-401, traffic-deps.ts): from the stored list of the agent, unconfirmed `traffic` edges from each
   * service checked through the agent to each service at a discovered address, at most MAX_TRAFFIC_EDGES_PER_DISCOVERY pairs, each pair
   * once (an existing edge is never touched but remembered, a pair whose reverse edge counts is skipped, a remembered pair never again;
   * the memory is audit_log, kept by the pruning of T-329). Its own transaction, after the list was written: the row
   * of the company is locked first (FOR NO KEY UPDATE, as every writer of dependencies, services/store.ts serialiseCompany), the agent
   * row is not locked at all, so the order of locks never meets the one of writeDiscoveries. Every written edge has its audit entry.
   */
  async suggestTrafficDeps(agent: AgentPrincipal): Promise<TrafficDepsOutcome> {
    return this.db.tenant(agent.orgId, async ({ query }): Promise<TrafficDepsOutcome> => {
      const orgId = agent.orgId;
      const [org] = await query('SELECT id FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [orgId]);
      if (org === undefined) return { written: 0, more: false };
      const fromRows = await query('SELECT DISTINCT service_id FROM checks WHERE org_id = $1 AND $2 = ANY (run_from)', [orgId, `agent:${agent.agentId.toLowerCase()}`]);
      const from = fromRows.map((row) => str(row['service_id'])).filter((id) => id !== '');
      if (from.length === 0) return { written: 0, more: false };
      const found = await query('SELECT host, port FROM agent_discoveries WHERE org_id = $1 AND agent_id = $2', [orgId, agent.agentId]);
      const discovered = found.flatMap((row) => (typeof row['host'] === 'string' && typeof row['port'] === 'number' ? [{ host: row['host'], port: row['port'] }] : []));
      if (discovered.length === 0) return { written: 0, more: false };
      const addressRows = await query(
        `SELECT se.service_id, s.type, se.base_url FROM service_envs se
           JOIN services s ON s.org_id = se.org_id AND s.id = se.service_id
          WHERE se.org_id = $1 AND se.base_url IS NOT NULL`,
        [orgId],
      );
      const addresses = addressRows.map((row) => ({ serviceId: str(row['service_id']), type: str(row['type']), baseUrl: str(row['base_url']) }));
      const matched = matchedServices(discovered, addresses).filter((id) => id !== '');
      if (matched.length === 0) return { written: 0, more: false };

      // What is known already: the edges from or to these services (any source or state; the reverse ones for "already counts the other
      // way") and every pair with a memory entry (TRAFFIC_DEP_ACTION in audit_log).
      const existing = new Set<string>();
      const confirmed = new Set<string>();
      const edgeRows = await query(
        `SELECT service_id, depends_on_id, (source = 'manual' OR confirmed_at IS NOT NULL) AS counts FROM service_deps
          WHERE org_id = $1 AND (service_id = ANY ($2::uuid[]) OR depends_on_id = ANY ($2::uuid[]))`,
        [orgId, from],
      );
      for (const row of edgeRows) {
        const key = edgeKey(str(row['service_id']), str(row['depends_on_id']));
        existing.add(key);
        if (row['counts'] === true) confirmed.add(key);
      }
      const remembered = new Set<string>();
      const memory = await query(
        'SELECT object_id FROM audit_log WHERE org_id = $1 AND object_type = $2 AND action = $3 AND left(object_id, 36) = ANY ($4::text[])',
        [orgId, TRAFFIC_DEP_OBJECT, TRAFFIC_DEP_ACTION, from],
      );
      for (const row of memory) remembered.add(str(row['object_id']));
      const picked = newTrafficEdges({ from, matched, known: { remembered, existing, confirmed }, max: MAX_TRAFFIC_EDGES_PER_DISCOVERY });
      if (picked.edges.length === 0 && picked.noted.length === 0) return { written: 0, more: picked.more };

      // KEY SHARE on both ends: a service deleted meanwhile is left out instead of failing the insert on its foreign key.
      let edges = picked.edges;
      let inserted: TrafficEdge[] = [];
      if (edges.length > 0) {
        const ids = [...new Set(edges.flatMap((e) => [e.from, e.to]))].sort();
        const alive = new Set((await query('SELECT id FROM services WHERE org_id = $1 AND id = ANY ($2::uuid[]) ORDER BY id FOR KEY SHARE', [orgId, ids])).map((row) => str(row['id'])));
        edges = edges.filter((e) => alive.has(e.from) && alive.has(e.to));
      }
      if (edges.length > 0) {
        const rows = await query(
          `INSERT INTO service_deps (org_id, service_id, depends_on_id, source)
           SELECT $1, (e ->> 'from')::uuid, (e ->> 'to')::uuid, 'traffic' FROM jsonb_array_elements($2::jsonb) AS e
           ON CONFLICT (org_id, service_id, depends_on_id) DO NOTHING
           RETURNING service_id, depends_on_id`,
          [orgId, JSON.stringify(edges)],
        );
        inserted = rows.map((row) => ({ from: str(row['service_id']), to: str(row['depends_on_id']) }));
      }
      // One memory entry per pair: a written edge says what it wrote; a pair whose edge was there already (read above, or an insert
      // that met one) says so, nothing of the edge changed.
      const written = new Set(inserted.map((e) => edgeKey(e.from, e.to)));
      const unchanged = [...picked.noted, ...edges.filter((e) => !written.has(edgeKey(e.from, e.to)))];
      const entries = [
        ...inserted.map((e) => ({ e, after: { service_id: e.from, depends_on_id: e.to, source: 'traffic', confirmed: false, agent_id: agent.agentId } })),
        ...unchanged.map((e) => ({ e, after: { service_id: e.from, depends_on_id: e.to, edge_existed: true, agent_id: agent.agentId } })),
      ].map(({ e, after }) => ({ id: randomUUID(), key: edgeKey(e.from, e.to), diff: { after } }));
      if (entries.length > 0) {
        await query(
          `INSERT INTO audit_log (org_id, id, actor_type, action, object_type, object_id, diff, source)
           SELECT $1, (e ->> 'id')::uuid, 'system', $2, $3, e ->> 'key', e -> 'diff', 'system' FROM jsonb_array_elements($4::jsonb) AS e`,
          [orgId, TRAFFIC_DEP_ACTION, TRAFFIC_DEP_OBJECT, JSON.stringify(entries)],
        );
      }
      return { written: inserted.length, more: picked.more };
    });
  }

  /**
   * Called when the agent may have been silent too long; judged in the transaction, after the row lock, by the stored last_seen_at
   * against the clock of the database (the clock that wrote it, T-246), never the clock of this process, as the worker sweep does.
   */
  async markOffline(agent: AgentPrincipal): Promise<OfflineReport> {
    return this.db.tenant(agent.orgId, ({ query }) => markOffline(query, agent.orgId, agent.agentId, this.params));
  }
}

/** The last_seen_at a statement wrote (RETURNING), in epoch ms. */
function storedTime(row: Readonly<Record<string, unknown>> | undefined): number {
  const at = row?.['last_seen_at'];
  if (!(at instanceof Date)) throw new RangeError('the database returned no last_seen_at');
  return at.getTime();
}

/** The payload of the stored row: what the server changed is added; above MAX_PAYLOAD_BYTES only the outcome is kept. */
export function payloadOf(payload: ResultMessage['payload'], droppedKeys: number, atFromAgent: boolean): JsonObject | null {
  if (payload === null && droppedKeys === 0 && atFromAgent) return null;
  // What the server changed, in the payload of the row: keys it could not keep, and a time it supplied itself.
  const out: JsonObject = {
    ...(payload ?? {}),
    ...(droppedKeys > 0 ? { keys_dropped: droppedKeys } : {}),
    ...(atFromAgent ? {} : { at_by_server: true }),
  };
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') <= MAX_PAYLOAD_BYTES) return out;
  const outcome = out['outcome'];
  return { ...(outcome === undefined ? {} : { outcome }), details_dropped: true };
}
