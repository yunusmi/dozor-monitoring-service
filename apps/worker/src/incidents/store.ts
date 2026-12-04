// Every statement of the incident engine, in the tenant scope of the result writer (dozor_app, app.org_id set, RLS). Every query also
// names org_id: a tenant query relies on the scope, not on RLS alone. Writes that a decision makes against values it read are
// conditional (core/incidents Expect); zero rows is an EngineConflict.
import { HeartbeatConfig } from '@dozor/contracts/common';
import type { Row } from '@dozor/database/client';
import type { NewResult } from '@dozor/database/models/ops';
import {
  MAX_ROUND_SPAN_MS,
  type AlertUpsert,
  type ExistingAlert,
  type Incident,
  type IncidentChange,
  type LocationResult,
  type MaintenanceWindow,
  type Round,
  type RoundVerdict,
} from '@dozor/core/incidents';
import { EngineConflict } from './conflict.ts';
import type { NotifyPayload } from './notifications.ts';
import type { BindingRow, OpeningPolicy, PolicyRows } from './policy.ts';
import { changeStatement, eventsStatement, INCIDENT_COLUMNS, ms, toIncident, toRound } from './rows.ts';

export type Query = (sql: string, values?: readonly unknown[]) => Promise<Row[]>;

/** A result is written at most this long before its round (clocks of two hosts differ a little); see results/writer.ts. */
export const RESULT_LOOKBACK_MS = 5 * 60_000;

/**
 * FOR NO KEY UPDATE on the due row of the check: writers of results of one check, and the round sweep, wait for each other, so the last
 * result of a round always sees the others and decides it; the scheduler skips the row for that moment. false: the check is gone.
 */
export async function lockCheckDue(query: Query, orgId: string, checkId: string): Promise<boolean> {
  return (await query('SELECT 1 AS found FROM check_due WHERE org_id = $1 AND check_id = $2 FOR NO KEY UPDATE', [orgId, checkId])).length > 0;
}

const CHECK_COLUMNS = `c.id, c.service_id, s.name AS service_name, c.kind, c.severity, c.run_from, c.interval_s, c.timeout_ms, c.flap_n,
  c.flap_m, c.min_locations, CASE WHEN c.kind = 'heartbeat' THEN c.config END AS heartbeat_config`;

/** What the writer holds after the first statement of a result (lockForResult). */
export interface ResultLock {
  /** The due row is locked; false: the check is gone. */
  readonly due: boolean;
  /** The company row is held FOR KEY SHARE (IncidentStore.shareCompany); false: the company is gone. */
  readonly company: boolean;
  /** The check, read only when the company row is held; null otherwise or when it is gone. */
  readonly check: CheckRow | null;
}

/**
 * lockCheckDue, then IncidentStore.shareCompany, then IncidentStore.check, in one round trip (T-222). The lock order stays: the company
 * row is locked only after the due row (its CTE reads `due`, so it runs after it). Only the locked rows are re-read after a wait (READ
 * COMMITTED): the check row may be as old as the start of this statement, which writers of results never change. Every read that must
 * see the result committed by a writer this one waited for (duplicates, rounds, cursor) runs in a LATER statement.
 */
export async function lockForResult(query: Query, orgId: string, checkId: string): Promise<ResultLock> {
  const rows = await query(
    `WITH due AS MATERIALIZED (SELECT 1 AS found FROM check_due WHERE org_id = $1 AND check_id = $2 FOR NO KEY UPDATE),
          company AS MATERIALIZED (SELECT 1 AS found FROM orgs WHERE id = $1 AND EXISTS (SELECT 1 FROM due) FOR KEY SHARE)
     SELECT EXISTS (SELECT 1 FROM due) AS due_found, EXISTS (SELECT 1 FROM company) AS company_found, ${CHECK_COLUMNS}
       FROM (SELECT 1 AS one) AS one
       LEFT JOIN (checks c JOIN services s ON s.org_id = c.org_id AND s.id = c.service_id)
         ON c.org_id = $1 AND c.id = $2 AND EXISTS (SELECT 1 FROM company)`,
    [orgId, checkId],
  );
  const row = rows[0];
  const due = row?.['due_found'] === true;
  const company = due && row?.['company_found'] === true;
  return { due, company, check: company && row !== undefined && row['id'] !== null ? toCheckRow(row) : null };
}

/** What storeResultOnce found and did. */
export interface StoredResult {
  /** false: a result of the same environment, location and round exists already (nothing was written). */
  readonly inserted: boolean;
  /** The round row of the result exists already (IncidentStore.createRound would do nothing). */
  readonly roundExists: boolean;
  /** IncidentStore.cursor of the check in the environment, read after the due row was locked. */
  readonly cursor: Cursor;
}

/**
 * The round of a result as IncidentEngine.roundPlan plans it: created with the result unless a trusted cursor (one not later than
 * `trustedUntil`, core round.ts) is at or past it, exactly as the engine creates it after the insert.
 */
export interface RoundToCreate {
  readonly at: number;
  readonly deadlineAt: number;
  readonly expected: Round['expected'];
  readonly trustedUntil: number;
}

/**
 * The duplicate test, the insert of the result, the round of the result (createRound, when `round` is given) and the reads the engine
 * starts with, in one round trip (T-222). Runs after lockForResult, so its snapshot sees every result of the check committed before the
 * lock was granted. `lookbackFrom` bounds the duplicate scan of the hypertable (results/writer.ts). A duplicate creates no round.
 */
export async function storeResultOnce(
  query: Query,
  orgId: string,
  row: NewResult,
  lookbackFrom: Date,
  round: RoundToCreate | null,
): Promise<StoredResult> {
  const create =
    round === null
      ? ''
      : `,
          rnd AS (INSERT INTO check_rounds (org_id, check_id, env_id, at, deadline_at, expected)
                  SELECT $2::uuid, $3::uuid, $4::uuid, $6::timestamptz, $13::timestamptz, $14::jsonb
                   WHERE EXISTS (SELECT 1 FROM ins)
                     AND NOT EXISTS (SELECT 1 FROM round_cursors WHERE org_id = $2 AND check_id = $3 AND env_id = $4
                                        AND last_round_at <= $15::timestamptz AND last_round_at >= $6::timestamptz)
                  ON CONFLICT DO NOTHING)`;
  const rows = await query(
    `WITH dup AS (SELECT 1 AS found FROM check_results_of_org
                   WHERE check_id = $3 AND env_id = $4 AND location = $5 AND round_at = $6 AND time >= $12 LIMIT 1),
          ins AS (INSERT INTO check_results_of_org (time, org_id, check_id, env_id, location, round_at, outcome, latency_ms, status, error,
                    payload)
                  SELECT $1::timestamptz, $2::uuid, $3::uuid, $4::uuid, $5::text, $6::timestamptz, $7::text, $8::integer, $9::integer,
                         $10::text, $11::jsonb
                   WHERE NOT EXISTS (SELECT 1 FROM dup) RETURNING 1 AS stored)${create}
     SELECT EXISTS (SELECT 1 FROM ins) AS inserted,
            EXISTS (SELECT 1 FROM check_rounds WHERE org_id = $2 AND check_id = $3 AND env_id = $4 AND at = $6) AS round_exists,
            (SELECT last_round_at FROM round_cursors WHERE org_id = $2 AND check_id = $3 AND env_id = $4) AS last_round_at,
            (SELECT max(closed_round_at) FROM incidents
              WHERE org_id = $2 AND root_check_id = $3 AND env_id = $4 AND kind = 'check' AND status = 'resolved') AS closed_round_at`,
    [
      row.time,
      orgId,
      row.checkId,
      row.envId,
      row.location,
      row.roundAt,
      row.outcome,
      row.latencyMs,
      row.status,
      row.error,
      row.payload === null ? null : JSON.stringify(row.payload),
      lookbackFrom,
      ...(round === null ? [] : [date(round.deadlineAt), JSON.stringify(round.expected), date(round.trustedUntil)]),
    ],
  );
  const found = rows[0] ?? {};
  return {
    inserted: found['inserted'] === true,
    roundExists: found['round_exists'] === true,
    cursor: { lastRoundAt: ms(found['last_round_at']), closedRoundAt: ms(found['closed_round_at']) },
  };
}

function toCheckRow(row: Row): CheckRow {
  return {
    id: String(row['id']),
    serviceId: String(row['service_id']),
    serviceName: String(row['service_name']),
    kind: String(row['kind']),
    severity: row['severity'] as CheckRow['severity'],
    runFrom: strings(row['run_from']),
    intervalS: Number(row['interval_s']),
    timeoutMs: Number(row['timeout_ms']),
    flapN: Number(row['flap_n']),
    flapM: Number(row['flap_m']),
    minLocations: Number(row['min_locations']),
    graceMin: graceOf(row['kind'], row['heartbeat_config']),
  };
}

/** What a round needs to be decided, read at once (IncidentStore.settleLoad). */
export interface SettleLoad {
  /** IncidentStore.undecided. */
  readonly undecided: { at: number; deadlineAt: number }[];
  /** IncidentStore.history up to the first undecided round with the limit asked for; empty when nothing is undecided. */
  readonly history: Round[];
}

/** What a decided round reads besides its history (IncidentStore.decisionContext). */
export interface DecisionContext {
  readonly open: Incident[];
  /** IncidentStore.alerts of the check in the open incidents. */
  readonly alerts: ExistingAlert[];
  readonly windows: MaintenanceWindow[];
  /** IncidentStore.dependsOn; null when no check incident is open in the environment (the graph is then never used). */
  readonly dependsOn: Map<string, string[]> | null;
  readonly place: EnvPlace;
  readonly bindings: BindingRow[];
  /** IncidentStore.admins of the environment (the targets of a copy without a policy). */
  readonly admins: string[];
}

/** The result of an opening (IncidentStore.openIncident). */
export interface Opened {
  readonly number: number;
  /** IncidentStore.fedBy of the check after the opening, the new incident included. */
  readonly fed: Incident[];
}

const byId = (a: Incident, b: Incident): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const orNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const params = (values: unknown[], ...added: unknown[]): string[] =>
  added.map((value) => {
    values.push(value);
    return `$${values.length}`;
  });

export interface CheckRow {
  readonly id: string;
  readonly serviceId: string;
  readonly serviceName: string;
  readonly kind: string;
  readonly severity: Incident['severity'];
  readonly runFrom: readonly string[];
  readonly intervalS: number;
  readonly timeoutMs: number;
  readonly flapN: number;
  readonly flapM: number;
  readonly minLocations: number;
  /** Grace of a heartbeat check (its config parsed like the heartbeat sweep does); null for other kinds or a config that is invalid. */
  readonly graceMin: number | null;
}

export interface EnvPlace {
  readonly exists: boolean;
  readonly archived: boolean;
  readonly inService: boolean;
}

export interface Cursor {
  readonly lastRoundAt: number | null;
  readonly closedRoundAt: number | null;
}

export interface NewIncident {
  readonly incident: Incident;
  readonly title: string;
  readonly policy: OpeningPolicy;
}

const date = (at: number): Date => new Date(at);

/** The grace of a heartbeat config, read with the same contract as the heartbeat sweep (default 15 min); null when it is invalid. */
function graceOf(kind: unknown, config: unknown): number | null {
  if (kind !== 'heartbeat') return null;
  const parsed = HeartbeatConfig('req').safeParse(config);
  return parsed.success ? parsed.data.grace_min : null;
}
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []);

export class IncidentStore {
  readonly #query: Query;
  readonly #orgId: string;
  readonly #newId: () => string;

  constructor(query: Query, orgId: string, newId: () => string) {
    this.#query = query;
    this.#orgId = orgId;
    this.#newId = newId;
  }

  get orgId(): string {
    return this.#orgId;
  }

  /** FOR KEY SHARE on the company row: every row the engine inserts references it (backend rules, row locks). */
  async shareCompany(): Promise<boolean> {
    return (await this.#query('SELECT 1 AS found FROM orgs WHERE id = $1 FOR KEY SHARE', [this.#orgId])).length > 0;
  }

  async check(checkId: string): Promise<CheckRow | null> {
    const rows = await this.#query(
      `SELECT ${CHECK_COLUMNS} FROM checks c JOIN services s ON s.org_id = c.org_id AND s.id = c.service_id WHERE c.org_id = $1 AND c.id = $2`,
      [this.#orgId, checkId],
    );
    const row = rows[0];
    return row === undefined ? null : toCheckRow(row);
  }

  /**
   * undecided(limit) and history(first undecided, historyLimit) in one round trip (T-222). The results of the rounds that are not
   * decided are bounded like history() bounds them: from the oldest open round minus the lookback to the newest plus its span.
   */
  async settleLoad(checkId: string, envId: string, limit: number, historyLimit: number): Promise<SettleLoad> {
    const rows = await this.#query(
      `WITH u AS (SELECT at, deadline_at FROM check_rounds
                   WHERE org_id = $1 AND check_id = $2 AND env_id = $3 AND verdict IS NULL ORDER BY at LIMIT $4),
            h AS (SELECT at, deadline_at, expected, verdict FROM check_rounds
                   WHERE org_id = $1 AND check_id = $2 AND env_id = $3 AND at <= (SELECT min(at) FROM u) ORDER BY at DESC LIMIT $5),
            b AS (SELECT min(at) - $6::bigint * interval '1 millisecond' AS lo, max(at) + $7::bigint * interval '1 millisecond' AS hi
                    FROM h WHERE verdict IS NULL)
       SELECT 'h' AS part, h.at, h.deadline_at, h.expected, h.verdict,
              CASE WHEN h.verdict IS NULL THEN
                (SELECT json_agg(json_build_object('location', r.location, 'outcome', r.outcome))
                   FROM check_results_of_org r, b
                  WHERE r.check_id = $2 AND r.env_id = $3 AND r.round_at = h.at AND r.time >= b.lo AND r.time <= b.hi) END AS results
         FROM h
       UNION ALL
       SELECT 'u', u.at, u.deadline_at, NULL, NULL, NULL FROM u
       ORDER BY 1, 2`,
      [this.#orgId, checkId, envId, limit, historyLimit, RESULT_LOOKBACK_MS, MAX_ROUND_SPAN_MS + RESULT_LOOKBACK_MS],
    );
    const undecided: SettleLoad['undecided'] = [];
    const history: Round[] = [];
    for (const row of rows) {
      if (row['part'] === 'u') undecided.push({ at: ms(row['at']) ?? Number.NaN, deadlineAt: ms(row['deadline_at']) ?? Number.NaN });
      else {
        const found: unknown = row['results'];
        const results: LocationResult[] = Array.isArray(found)
          ? found.map((r: Record<string, unknown>) => ({ location: String(r['location']), outcome: r['outcome'] as LocationResult['outcome'] }))
          : [];
        history.push(toRound(row, results));
      }
    }
    return { undecided, history };
  }

  /**
   * openIncidents, alerts of the check in them, windows, dependsOn, envPlace and bindings in one round trip (T-222), each as its own
   * method reads it. The graph is read only while a check incident is open in the environment.
   */
  async decisionContext(checkId: string, envId: string, serviceId: string, at: number): Promise<DecisionContext> {
    const rows = await this.#query(
      `WITH open AS (SELECT ${INCIDENT_COLUMNS} FROM incidents WHERE org_id = $1 AND env_id = $2 AND status <> 'resolved')
       SELECT o.*, a.incident_id AS alert_incident_id, a.wake AS alert_wake, ctx.*
         FROM (SELECT
           (SELECT json_agg(json_build_array(floor(extract(epoch FROM w.starts_at) * 1000), floor(extract(epoch FROM w.ends_at) * 1000),
                     w.service_ids) ORDER BY w.starts_at)
              FROM (SELECT starts_at, ends_at, service_ids FROM maintenance_windows
                     WHERE org_id = $1 AND suppress_alerts AND ends_at > $4 ORDER BY starts_at LIMIT 1000) w) AS ctx_windows,
           CASE WHEN EXISTS (SELECT 1 FROM open WHERE kind = 'check') THEN
             coalesce((SELECT json_agg(json_build_array(service_id, depends_on_id) ORDER BY service_id, depends_on_id)
                         FROM service_deps WHERE org_id = $1 AND confirmed_at IS NOT NULL), '[]'::json) END AS ctx_deps,
           (SELECT json_build_object('archived', e.archived_at IS NOT NULL, 'in_service',
                     EXISTS (SELECT 1 FROM service_envs se WHERE se.org_id = e.org_id AND se.service_id = $5 AND se.env_id = e.id))
              FROM environments e WHERE e.org_id = $1 AND e.id = $2) AS ctx_place,
           (SELECT json_agg(json_build_object('policy_id', policy_id, 'service_id', service_id, 'check_kind', check_kind,
                     'severity', severity))
              FROM policy_bindings WHERE org_id = $1) AS ctx_bindings,
           (SELECT json_agg(m.user_id ORDER BY m.role = 'owner' DESC, m.user_id)
              FROM (SELECT user_id, role FROM memberships
                     WHERE org_id = $1 AND role IN ('owner', 'admin') AND (scope_kind = 'all' OR $2::uuid = ANY (env_scope))
                     ORDER BY role = 'owner' DESC, user_id LIMIT 100) m) AS ctx_admins) AS ctx
         LEFT JOIN open o ON true
         LEFT JOIN incident_alerts a ON a.org_id = $1 AND a.incident_id = o.id AND a.check_id = $3
        ORDER BY o.started_at, o.id`,
      [this.#orgId, envId, checkId, date(at), serviceId],
    );
    const first = rows[0] ?? {};
    const open = rows.filter((row) => row['id'] !== null && row['id'] !== undefined);
    const windows = (Array.isArray(first['ctx_windows']) ? (first['ctx_windows'] as unknown[]) : []).map((w) => {
      const [startsAt, endsAt, serviceIds] = Array.isArray(w) ? (w as unknown[]) : [];
      return {
        startsAt: typeof startsAt === 'number' ? startsAt : Number.NaN,
        endsAt: typeof endsAt === 'number' ? endsAt : Number.NaN,
        serviceIds: strings(serviceIds),
        suppressAlerts: true as const,
      };
    });
    const deps = first['ctx_deps'];
    let dependsOn: Map<string, string[]> | null = null;
    if (Array.isArray(deps)) {
      dependsOn = new Map();
      for (const edge of deps as unknown[]) {
        const [from, to] = Array.isArray(edge) ? (edge as unknown[]) : [];
        dependsOn.set(String(from), [...(dependsOn.get(String(from)) ?? []), String(to)]);
      }
    }
    const place = first['ctx_place'];
    const bindings = Array.isArray(first['ctx_bindings']) ? (first['ctx_bindings'] as Record<string, unknown>[]) : [];
    const admins = Array.isArray(first['ctx_admins']) ? (first['ctx_admins'] as unknown[]).map(String) : [];
    return {
      open: open.map(toIncident),
      alerts: open
        .filter((row) => typeof row['alert_incident_id'] === 'string')
        .map((row) => ({ incidentId: String(row['alert_incident_id']), checkId, wake: row['alert_wake'] as ExistingAlert['wake'] })),
      windows,
      dependsOn,
      place:
        typeof place === 'object' && place !== null
          ? { exists: true, archived: Reflect.get(place, 'archived') === true, inService: Reflect.get(place, 'in_service') === true }
          : { exists: false, archived: false, inService: false },
      bindings: bindings.map((b) => ({
        policyId: String(b['policy_id']),
        serviceId: orNull(b['service_id']),
        checkKind: orNull(b['check_kind']),
        severity: orNull(b['severity']),
      })),
      admins,
    };
  }

  /** Whether the environment exists, is archived, and is one of the service (any row of service_envs, a disabled one too). */
  async envPlace(envId: string, serviceId: string): Promise<EnvPlace> {
    const rows = await this.#query(
      `SELECT e.archived_at,
              EXISTS (SELECT 1 FROM service_envs se WHERE se.org_id = e.org_id AND se.service_id = $3 AND se.env_id = e.id) AS in_service
         FROM environments e WHERE e.org_id = $1 AND e.id = $2`,
      [this.#orgId, envId, serviceId],
    );
    const row = rows[0];
    if (row === undefined) return { exists: false, archived: false, inService: false };
    return { exists: true, archived: row['archived_at'] !== null, inService: row['in_service'] === true };
  }

  async offlineAgents(agentIds: readonly string[]): Promise<Set<string>> {
    if (agentIds.length === 0) return new Set();
    const rows = await this.#query("SELECT id FROM agents WHERE org_id = $1 AND id = ANY ($2::uuid[]) AND status = 'offline'", [
      this.#orgId,
      agentIds,
    ]);
    return new Set(rows.map((row) => String(row['id'])));
  }

  async cursor(checkId: string, envId: string): Promise<Cursor> {
    const rows = await this.#query(
      `SELECT (SELECT last_round_at FROM round_cursors WHERE org_id = $1 AND check_id = $2 AND env_id = $3) AS last_round_at,
              (SELECT max(closed_round_at) FROM incidents
                WHERE org_id = $1 AND root_check_id = $2 AND env_id = $3 AND kind = 'check' AND status = 'resolved') AS closed_round_at`,
      [this.#orgId, checkId, envId],
    );
    const row = rows[0] ?? {};
    return { lastRoundAt: ms(row['last_round_at']), closedRoundAt: ms(row['closed_round_at']) };
  }

  /** Creates the round once; a round that exists already keeps what it froze. */
  async createRound(checkId: string, envId: string, at: number, deadlineAt: number, expected: Round['expected']): Promise<void> {
    await this.#query(
      `INSERT INTO check_rounds (org_id, check_id, env_id, at, deadline_at, expected) VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       ON CONFLICT DO NOTHING`,
      [this.#orgId, checkId, envId, date(at), date(deadlineAt), JSON.stringify(expected)],
    );
  }

  /** Undecided rounds of the check in the environment, oldest first. */
  async undecided(checkId: string, envId: string, limit: number): Promise<{ at: number; deadlineAt: number }[]> {
    const rows = await this.#query(
      `SELECT at, deadline_at FROM check_rounds WHERE org_id = $1 AND check_id = $2 AND env_id = $3 AND verdict IS NULL
        ORDER BY at LIMIT $4`,
      [this.#orgId, checkId, envId, limit],
    );
    return rows.map((row) => ({ at: ms(row['at']) ?? Number.NaN, deadlineAt: ms(row['deadline_at']) ?? Number.NaN }));
  }

  /** The rounds up to `at` (newest `limit`), oldest -> newest, with the results of those that are not decided. */
  async history(checkId: string, envId: string, at: number, limit: number): Promise<Round[]> {
    const rows = (
      await this.#query(
        `SELECT at, deadline_at, expected, verdict FROM check_rounds
          WHERE org_id = $1 AND check_id = $2 AND env_id = $3 AND at <= $4 ORDER BY at DESC LIMIT $5`,
        [this.#orgId, checkId, envId, date(at), limit],
      )
    ).reverse();
    const open = rows.filter((row) => row['verdict'] === null).map((row) => row['at'] as Date);
    const results = new Map<number, LocationResult[]>();
    if (open.length > 0) {
      // A result of a round is written between a little before it (clocks) and its deadline, at most MAX_ROUND_SPAN_MS after it: the
      // scan of the hypertable is bounded on both sides.
      const instants = open.map((d) => d.getTime());
      const from = Math.min(...instants) - RESULT_LOOKBACK_MS;
      const to = Math.max(...instants) + MAX_ROUND_SPAN_MS + RESULT_LOOKBACK_MS;
      const found = await this.#query(
        `SELECT round_at, location, outcome FROM check_results_of_org
          WHERE check_id = $1 AND env_id = $2 AND round_at = ANY ($3::timestamptz[]) AND time >= $4 AND time <= $5`,
        [checkId, envId, open, date(from), date(to)],
      );
      for (const row of found) {
        const key = ms(row['round_at']) ?? Number.NaN;
        const list = results.get(key) ?? [];
        list.push({ location: String(row['location']), outcome: row['outcome'] as LocationResult['outcome'] });
        results.set(key, list);
      }
    }
    return rows.map((row) => toRound(row, results.get(ms(row['at']) ?? Number.NaN) ?? []));
  }

  async openIncidents(envId: string): Promise<Incident[]> {
    const rows = await this.#query(
      `SELECT ${INCIDENT_COLUMNS} FROM incidents WHERE org_id = $1 AND env_id = $2 AND status <> 'resolved' ORDER BY started_at, id`,
      [this.#orgId, envId],
    );
    return rows.map(toIncident);
  }

  async incident(id: string): Promise<Incident | null> {
    const rows = await this.#query(`SELECT ${INCIDENT_COLUMNS} FROM incidents WHERE org_id = $1 AND id = $2`, [this.#orgId, id]);
    return rows[0] === undefined ? null : toIncident(rows[0]);
  }

  /** The copy of the policy of an incident, with the id of the live policy (null: none, or deleted since). */
  async policyCopy(incidentId: string): Promise<{ snapshot: unknown; policyId: string | null } | null> {
    const rows = await this.#query('SELECT escalation_policy_snapshot, policy_id FROM incidents WHERE org_id = $1 AND id = $2', [
      this.#orgId,
      incidentId,
    ]);
    const row = rows[0];
    if (row === undefined) return null;
    return { snapshot: row['escalation_policy_snapshot'], policyId: typeof row['policy_id'] === 'string' ? row['policy_id'] : null };
  }

  /** Open incidents of the environment that the check feeds: its own and those it has an alert row in. */
  async fedBy(checkId: string, envId: string): Promise<Incident[]> {
    const rows = await this.#query(
      `SELECT ${INCIDENT_COLUMNS} FROM incidents i
        WHERE i.org_id = $1 AND i.env_id = $3 AND i.status <> 'resolved'
          AND ((i.kind = 'check' AND i.root_check_id = $2)
            OR EXISTS (SELECT 1 FROM incident_alerts a WHERE a.org_id = i.org_id AND a.incident_id = i.id AND a.check_id = $2))
        ORDER BY i.id`,
      [this.#orgId, checkId, envId],
    );
    return rows.map(toIncident);
  }

  async alerts(checkId: string, incidentIds: readonly string[]): Promise<ExistingAlert[]> {
    if (incidentIds.length === 0) return [];
    const rows = await this.#query(
      'SELECT incident_id, check_id, wake FROM incident_alerts WHERE org_id = $1 AND check_id = $2 AND incident_id = ANY ($3::uuid[])',
      [this.#orgId, checkId, incidentIds],
    );
    return rows.map((row) => ({
      incidentId: String(row['incident_id']),
      checkId: String(row['check_id']),
      wake: row['wake'] as ExistingAlert['wake'],
    }));
  }

  /** Confirmed edges only (a traffic edge counts after a person confirmed it, Q-39). */
  async dependsOn(): Promise<Map<string, string[]>> {
    const rows = await this.#query(
      'SELECT service_id, depends_on_id FROM service_deps WHERE org_id = $1 AND confirmed_at IS NOT NULL ORDER BY service_id, depends_on_id',
      [this.#orgId],
    );
    const graph = new Map<string, string[]>();
    for (const row of rows) {
      const from = String(row['service_id']);
      graph.set(from, [...(graph.get(from) ?? []), String(row['depends_on_id'])]);
    }
    return graph;
  }

  /**
   * Windows that suppress alerts and have not ended. A repeating window (`repeat`) is matched by its stored occurrence only: the format
   * of a repeat rule is not fixed by the spec, so no further occurrence is expanded here.
   */
  async windows(at: number): Promise<MaintenanceWindow[]> {
    const rows = await this.#query(
      `SELECT starts_at, ends_at, service_ids FROM maintenance_windows
        WHERE org_id = $1 AND suppress_alerts AND ends_at > $2 ORDER BY starts_at LIMIT 1000`,
      [this.#orgId, date(at)],
    );
    return rows.map((row) => ({
      startsAt: ms(row['starts_at']) ?? Number.NaN,
      endsAt: ms(row['ends_at']) ?? Number.NaN,
      serviceIds: strings(row['service_ids']),
      suppressAlerts: true,
    }));
  }

  /**
   * Owners and admins of the company who may see the environment of the incident (unlimited, or the environment in their scope),
   * owners first: the targets of the copy of an incident without a policy (Q-40).
   */
  async admins(envId: string): Promise<string[]> {
    const rows = await this.#query(
      `SELECT user_id FROM memberships
        WHERE org_id = $1 AND role IN ('owner', 'admin') AND (scope_kind = 'all' OR $2::uuid = ANY (env_scope))
        ORDER BY role = 'owner' DESC, user_id LIMIT 100`,
      [this.#orgId, envId],
    );
    return rows.map((row) => String(row['user_id']));
  }

  async bindings(): Promise<BindingRow[]> {
    const rows = await this.#query('SELECT policy_id, service_id, check_kind, severity FROM policy_bindings WHERE org_id = $1', [
      this.#orgId,
    ]);
    const orNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
    return rows.map((row) => ({
      policyId: String(row['policy_id']),
      serviceId: orNull(row['service_id']),
      checkKind: orNull(row['check_kind']),
      severity: orNull(row['severity']),
    }));
  }

  async policy(policyId: string): Promise<PolicyRows | null> {
    const head = (
      await this.#query('SELECT id, version, repeat_times, repeat_pause_min FROM escalation_policies WHERE org_id = $1 AND id = $2', [
        this.#orgId,
        policyId,
      ])
    )[0];
    if (head === undefined) return null;
    const steps = await this.#query(
      'SELECT delay_min, targets FROM policy_steps WHERE org_id = $1 AND policy_id = $2 ORDER BY position',
      [this.#orgId, policyId],
    );
    return {
      id: String(head['id']),
      version: Number(head['version']),
      repeatTimes: Number(head['repeat_times']),
      repeatPauseMin: Number(head['repeat_pause_min']),
      steps: steps.map((row) => ({ delayMin: Number(row['delay_min']), targets: row['targets'] })),
    };
  }

  // ---- writes ----------------------------------------------------------------------------------------------------------------

  /** Compare-and-set of the cursor (core round.ts CursorUpdate). */
  async moveCursor(checkId: string, envId: string, expect: number | null, set: number): Promise<void> {
    const rows =
      expect === null
        ? await this.#query(
            `INSERT INTO round_cursors (org_id, check_id, env_id, last_round_at) VALUES ($1, $2, $3, $4)
             ON CONFLICT DO NOTHING RETURNING 1 AS moved`,
            [this.#orgId, checkId, envId, date(set)],
          )
        : await this.#query(
            `UPDATE round_cursors SET last_round_at = $4 WHERE org_id = $1 AND check_id = $2 AND env_id = $3 AND last_round_at = $5
             RETURNING 1 AS moved`,
            [this.#orgId, checkId, envId, date(set), date(expect)],
          );
    if (rows.length === 0) throw new EngineConflict('cursor');
  }

  /** Writes the verdict of a round once (the trigger check_rounds_verdict_once guards it as well). */
  async storeVerdict(checkId: string, envId: string, at: number, verdict: RoundVerdict): Promise<void> {
    const rows = await this.#query(
      `UPDATE check_rounds SET verdict = $5 WHERE org_id = $1 AND check_id = $2 AND env_id = $3 AND at = $4 AND verdict IS NULL
       RETURNING 1 AS stored`,
      [this.#orgId, checkId, envId, date(at), verdict],
    );
    if (rows.length === 0) throw new EngineConflict('verdict');
  }

  /**
   * moveCursor, then storeVerdict, in one round trip (T-222); the same conflicts, the cursor's first. `lockCompany`: the company row is
   * also locked FOR NO KEY UPDATE for the opening that follows (openIncident with `locked`), after the due row and the KEY SHARE as
   * always. The two updates touch only rows of the check, which the due row lock already serialises, so waiting for the company row
   * changes nothing they read.
   */
  async decide(
    checkId: string,
    envId: string,
    expect: number | null,
    set: number,
    verdict: RoundVerdict,
    lockCompany = false,
  ): Promise<void> {
    const move =
      expect === null
        ? `INSERT INTO round_cursors (org_id, check_id, env_id, last_round_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING 1 AS moved`
        : `UPDATE round_cursors SET last_round_at = $4 WHERE org_id = $1 AND check_id = $2 AND env_id = $3 AND last_round_at = $6
           RETURNING 1 AS moved`;
    const rows = await this.#query(
      `WITH moved AS (${move}),
            stored AS (UPDATE check_rounds SET verdict = $5 WHERE org_id = $1 AND check_id = $2 AND env_id = $3 AND at = $4 AND verdict IS NULL
                       RETURNING 1 AS stored)
       SELECT EXISTS (SELECT 1 FROM moved) AS moved, EXISTS (SELECT 1 FROM stored) AS stored${
         lockCompany ? ', EXISTS (SELECT 1 FROM orgs WHERE id = $1 FOR NO KEY UPDATE) AS locked' : ''
       }`,
      [this.#orgId, checkId, envId, date(set), verdict, ...(expect === null ? [] : [date(expect)])],
    );
    if (rows[0]?.['moved'] !== true) throw new EngineConflict('cursor');
    if (rows[0]['stored'] !== true) throw new EngineConflict('verdict');
  }

  /**
   * An opening in two round trips (T-222): the company row lock (insertIncident), then ONE statement with the incident, its events, its
   * new alert row, its outbox rows and fedBy of the check. The insert must not share the statement of the lock: its snapshot would be
   * older than the lock and miss the number of the opening it waited for. fedBy is read after the lock as before; the new incident comes
   * from RETURNING, the others from the snapshot of this statement (they do not see the rows this statement inserts, which belong only
   * to the new incident).
   */
  async openIncident(
    n: NewIncident,
    events: IncidentChange['events'],
    alert: AlertUpsert,
    payloads: readonly NotifyPayload[],
    fed: { readonly checkId: string; readonly envId: string },
    locked = false,
  ): Promise<Opened> {
    // Only a new alert row is inserted here; the engine takes the old path for any other.
    if (!alert.isNew) throw new RangeError('openIncident inserts a new alert row only');
    if (!locked) await this.#query('SELECT 1 AS locked FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [this.#orgId]);
    const i = n.incident;
    const t = (v: number | null): Date | null => (v === null ? null : date(v));
    const values: unknown[] = [
      this.#orgId,
      i.id,
      i.kind,
      i.envId,
      i.rootCheckId,
      i.rootServiceId,
      i.agentId,
      i.severity,
      i.status,
      n.title,
      date(i.startedAt),
      t(i.ackedAt),
      i.ackedBy,
      t(i.resolvedAt),
      i.escalated,
      i.escalationLevel,
      i.planBase,
      t(i.lastNotifiedAt),
      t(i.lastStepAt),
      t(i.lastAlertAt),
      n.policy.policyId,
      t(i.escalateAt),
      i.escalationWaits,
      i.maintenance,
      i.groupedInto,
      t(i.openedRoundAt),
      t(i.closedRoundAt),
      JSON.stringify(n.policy.snapshot),
    ];
    const parts = [
      `inc AS (INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, agent_id, severity, status, title,
         started_at, acked_at, acked_by, resolved_at, escalated, escalation_level, escalation_plan_base, last_notified_at, last_step_at,
         last_alert_at, policy_id, escalate_at, escalation_waits, maintenance, grouped_into, opened_round_at, closed_round_at,
         escalation_policy_snapshot)
       VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
         $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28::jsonb)
       RETURNING ${INCIDENT_COLUMNS}, number)`,
    ];
    if (events.length > 0) {
      const tuples = events.map((event) => {
        const [id, type, actor, data] = params(values, this.#newId(), event.type, event.actorId, JSON.stringify(event.data));
        return `($1, ${id}, $2, ${type}, ${actor}, ${data}::jsonb)`;
      });
      parts.push(`ev AS (INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ${tuples.join(', ')})`);
    }
    const [incidentId, checkId, at, wake] = params(values, alert.incidentId, alert.checkId, date(alert.at), alert.wake);
    parts.push(
      `al AS (INSERT INTO incident_alerts (org_id, incident_id, check_id, first_at, last_at, count, wake)
              VALUES ($1, ${incidentId}, ${checkId}, ${at}, ${at}, 1, ${wake}))`,
    );
    if (payloads.length > 0) {
      const tuples = payloads.map((payload) => `($1, 'notify', ${params(values, JSON.stringify(payload))[0] ?? ''}::jsonb)`);
      parts.push(`ob AS (INSERT INTO outbox (org_id, kind, payload) VALUES ${tuples.join(', ')})`);
    }
    const [fedCheck, fedEnv] = params(values, fed.checkId, fed.envId);
    parts.push(
      `fed AS (SELECT ${INCIDENT_COLUMNS} FROM incidents i
                WHERE i.org_id = $1 AND i.env_id = ${fedEnv} AND i.status <> 'resolved'
                  AND ((i.kind = 'check' AND i.root_check_id = ${fedCheck})
                    OR EXISTS (SELECT 1 FROM incident_alerts a WHERE a.org_id = i.org_id AND a.incident_id = i.id AND a.check_id = ${fedCheck})))`,
    );
    const rows = await this.#query(
      `WITH ${parts.join(',\n')}
       SELECT true AS created, number, ${INCIDENT_COLUMNS} FROM inc
       UNION ALL
       SELECT false, NULL, ${INCIDENT_COLUMNS} FROM fed`,
      values,
    );
    const created = rows.find((row) => row['created'] === true);
    // The new incident as fedBy would read it after the insert: open, in the environment, the check's own or holding its alert row.
    const feeds = (row: Row): boolean =>
      String(row['env_id']).toLowerCase() === fed.envId.toLowerCase() &&
      row['status'] !== 'resolved' &&
      ((row['kind'] === 'check' && row['root_check_id'] === fed.checkId) || (alert.checkId === fed.checkId && alert.incidentId === row['id']));
    const found = rows.filter((row) => row['created'] !== true || feeds(row));
    return { number: Number(created?.['number']), fed: found.map(toIncident).sort(byId) };
  }

  /**
   * Inserts a new incident. Openings of one company are serialised by FOR NO KEY UPDATE on its row, so the next number cannot be taken
   * twice; it does not conflict with the KEY SHARE of foreign-key inserts. The unique index one_open_per_check is the precondition of
   * the opening (a violation is a conflict).
   */
  async insertIncident(n: NewIncident): Promise<number> {
    await this.#query('SELECT 1 AS locked FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [this.#orgId]);
    const i = n.incident;
    const t = (v: number | null): Date | null => (v === null ? null : date(v));
    const rows = await this.#query(
      `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, agent_id, severity, status, title,
         started_at, acked_at, acked_by, resolved_at, escalated, escalation_level, escalation_plan_base, last_notified_at, last_step_at,
         last_alert_at, policy_id, escalate_at, escalation_waits, maintenance, grouped_into, opened_round_at, closed_round_at,
         escalation_policy_snapshot)
       VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
         $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28::jsonb)
       RETURNING number`,
      [
        this.#orgId,
        i.id,
        i.kind,
        i.envId,
        i.rootCheckId,
        i.rootServiceId,
        i.agentId,
        i.severity,
        i.status,
        n.title,
        date(i.startedAt),
        t(i.ackedAt),
        i.ackedBy,
        t(i.resolvedAt),
        i.escalated,
        i.escalationLevel,
        i.planBase,
        t(i.lastNotifiedAt),
        t(i.lastStepAt),
        t(i.lastAlertAt),
        n.policy.policyId,
        t(i.escalateAt),
        i.escalationWaits,
        i.maintenance,
        i.groupedInto,
        t(i.openedRoundAt),
        t(i.closedRoundAt),
        JSON.stringify(n.policy.snapshot),
      ],
    );
    return Number(rows[0]?.['number']);
  }

  /** The conditional UPDATE of one change and its events. */
  async applyChange(change: Pick<IncidentChange, 'incidentId' | 'patch' | 'expect' | 'events'>): Promise<void> {
    const { sql, values } = changeStatement(this.#orgId, change);
    if ((await this.#query(sql, values)).length === 0) throw new EngineConflict('incident');
    await this.appendEvents(change.incidentId, change.events);
  }

  async appendEvents(incidentId: string, events: IncidentChange['events']): Promise<void> {
    const statement = eventsStatement(this.#orgId, incidentId, events, this.#newId);
    if (statement !== null) await this.#query(statement.sql, statement.values);
  }

  /** core opening.ts AlertUpsert: an insert that must be new, or an update of the wake as it was read. */
  async upsertAlert(alert: AlertUpsert): Promise<void> {
    if (alert.isNew) {
      await this.#query(
        `INSERT INTO incident_alerts (org_id, incident_id, check_id, first_at, last_at, count, wake) VALUES ($1, $2, $3, $4, $4, 1, $5)`,
        [this.#orgId, alert.incidentId, alert.checkId, date(alert.at), alert.wake],
      );
      return;
    }
    const rows = await this.#query(
      `UPDATE incident_alerts SET last_at = greatest(last_at, $4), count = count + 1, wake = $5
        WHERE org_id = $1 AND incident_id = $2 AND check_id = $3 AND wake = $6 RETURNING 1 AS updated`,
      [this.#orgId, alert.incidentId, alert.checkId, date(alert.at), alert.wake, alert.expectWake],
    );
    if (rows.length === 0) throw new EngineConflict('alert');
  }

  async notify(payloads: readonly NotifyPayload[]): Promise<void> {
    for (const payload of payloads) {
      await this.#query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb)", [
        this.#orgId,
        JSON.stringify(payload),
      ]);
    }
  }
}

