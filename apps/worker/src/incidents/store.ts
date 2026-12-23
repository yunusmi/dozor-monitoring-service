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
import { openingRefusal, type PlaceRefusal } from './access.ts';
import { EngineConflict } from './conflict.ts';
import { candidatesStatement, type DeployCandidates, fenceCte, toCandidates } from './deploy-link.ts';
import type { RoundInvalid } from '../notifier/core/payload.ts';
import type { NotifyPayload } from './notifications.ts';
import type { BindingRow, OpeningPolicy, PolicyRows } from './policy.ts';
import type { KnownStamps, RulesRead, StoredRulesDoc } from './rules-cache.ts';
import {
  INCIDENT_INTO,
  INCIDENT_ROW,
  incidentValues as sharedIncidentValues,
  notifyOutboxStatement,
} from '@dozor/database/incidents';
import { changeStatementWithEvent, incidentPayload, type RealtimeStamp, realtimeInsert } from './realtime.ts';
import { agentOf } from './rounds.ts';
import { INCIDENT_COLUMNS, INCIDENT_NULLS, ms, type Statement, toIncident, toRound } from './rows.ts';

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
  c.flap_m, c.min_locations, c.cloud_paused_reason, CASE WHEN c.kind = 'heartbeat' THEN c.config END AS heartbeat_config`;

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
 * COMMITTED): the check row is read with the snapshot of this statement, taken BEFORE any wait for the due row. An edit of the check
 * committed during that wait (an API change of run_from, flap_n, ...) is not seen by this result, although the writer it waited for may
 * have seen it; this result is judged with the check as it was when its statement started, the next one sees the edit. Every read that
 * must see the result committed by a writer this one waited for (duplicates, rounds, cursor) runs in a LATER statement.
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

/**
 * The locations a check runs from now: while its cloud runs are paused (T-353, `cloud_paused_reason` set, the scheduler publishes no cloud
 * job) only its agent locations. A round then expects only the agents and is judged as an agent-only check is (core quorum.ts: any
 * one agent confirms, whatever min_locations says), so a mixed check never waits for silent clouds (blind) and an incident it opened
 * can resolve. A paused cloud-only check has no location left: no round is created. Any reason counts as paused (fail closed, as the
 * scheduler reads it).
 */
export function runFromOf(runFrom: readonly string[], cloudPausedReason: unknown): string[] {
  return cloudPausedReason === null || cloudPausedReason === undefined ? [...runFrom] : runFrom.filter((location) => agentOf(location) !== null);
}

function toCheckRow(row: Row): CheckRow {
  return {
    id: String(row['id']),
    serviceId: String(row['service_id']),
    serviceName: String(row['service_name']),
    kind: String(row['kind']),
    severity: row['severity'] as CheckRow['severity'],
    runFrom: runFromOf(strings(row['run_from']), row['cloud_paused_reason']),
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
  /** The alert rules of the company and the environment with their row versions (rules-cache.ts). */
  readonly rules: RulesRead;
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

/**
 * The result of an opening (IncidentStore.openIncident). `fed` is IncidentStore.fedBy of the check after the statement, the new incident
 * included. Not opened: the place of the environment, read again after the company row was granted, refuses it (T-279, `refusal`);
 * nothing of the incident was written.
 */
export type Opened =
  | { readonly opened: true; readonly number: number; readonly fed: Incident[] }
  | { readonly opened: false; readonly refusal: PlaceRefusal; readonly fed: Incident[] };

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
  /** run_from, without the cloud locations while the cloud runs are paused (runFromOf, T-353). */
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

/**
 * T-196: the instant of an event draft as the engine decided it (core IncidentEventDraft.at, the `now` that also went into the incident
 * row), so the timeline and the row stand on one clock. An instant that is not a valid time refuses the decision (RangeError, the
 * transaction rolls back): it never falls back to the time of the database.
 */
export function eventAt(event: { readonly at: number }): Date {
  const at = typeof event.at === 'number' && Number.isFinite(event.at) ? new Date(event.at) : null;
  if (at === null || Number.isNaN(at.getTime())) throw new RangeError('an incident event without a valid instant');
  return at;
}

/**
 * The one INSERT of the events of one incident with their own instants (eventAt): the statement of @dozor/database/incidents
 * eventsStatement plus the column `at` (migration 0004-21 grants it to dozor_app). The writers that decide at the database clock (the
 * API, the janitor) keep eventsStatement and the column default. null: no events.
 */
export function engineEventsStatement(
  orgId: string,
  incidentId: string,
  events: IncidentChange['events'],
  newId: () => string,
): Statement | null {
  if (events.length === 0) return null;
  // Every instant first: a refused one takes no id.
  const instants = events.map(eventAt);
  const values: unknown[] = [orgId, incidentId];
  const tuples = events.map((event, i) => {
    const [id, type, actor, data, when] = params(values, newId(), event.type, event.actorId, JSON.stringify(event.data), instants[i]);
    return `($1, ${id}, $2, ${type}, ${actor}, ${data}::jsonb, ${when}::timestamptz)`;
  });
  return { sql: `INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data, at) VALUES ${tuples.join(', ')}`, values };
}

/**
 * The one query of the owners and admins of the company who may see the environment `env` (unlimited, or the environment in their
 * scope), owners first: the targets of the copy of an incident without a policy (Q-40). IncidentStore.admins, decisionContext.
 */
const adminsSql = (env: string): string =>
  `SELECT user_id, role FROM memberships
    WHERE org_id = $1 AND role IN ('owner', 'admin') AND (scope_kind = 'all' OR ${env}::uuid = ANY (env_scope))
    ORDER BY role = 'owner' DESC, user_id LIMIT 100`;

/** One element of the steps of IncidentStore.policy; an element that is not an object is a step without delay and targets. */
function stepOf(row: unknown): PolicyRows['steps'][number] {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return { delayMin: Number.NaN, targets: undefined };
  return { delayMin: Number(Reflect.get(row, 'delay_min')), targets: Reflect.get(row, 'targets') };
}

// The one INSERT of an incident (IncidentStore.insertIncident, openIncident) is INCIDENT_INTO ... INCIDENT_ROW of @dozor/database/incidents
// (T-240, the API's manual opening writes the same): $1 the company, then incidentValues from $2. The number is max + 1 of the company;
// the caller holds the company row FOR NO KEY UPDATE, in an EARLIER statement than this one.

/** Whether the environment of incidentValues ($4) is a live (not archived) environment of the company ($1): insertIncident's condition. */
const LIVE_ENV = 'SELECT 1 FROM environments e WHERE e.org_id = $1 AND e.id = $4 AND e.archived_at IS NULL';

/**
 * The place of the incident of incidentValues ($4 the environment, $6 the root service), as decisionContext reads it, for an opening
 * (openIncident): read by the statement of the insert, so after the company row was granted (T-279).
 */
const OPENING_PLACE = `SELECT e.archived_at IS NOT NULL AS archived,
         EXISTS (SELECT 1 FROM service_envs se WHERE se.org_id = e.org_id AND se.service_id = $6 AND se.env_id = e.id) AS in_service
    FROM environments e WHERE e.org_id = $1 AND e.id = $4`;

/** The values $1..$28 of an incident insert (INCIDENT_INTO ... INCIDENT_ROW). */
const incidentValues = (orgId: string, n: NewIncident): unknown[] => sharedIncidentValues(orgId, n.incident, n.title, n.policy);

/** The one query of the windows that suppress alerts and have not ended at the parameter `at` (IncidentStore.windows, decisionContext). */
const windowsSql = (at: string): string =>
  `SELECT starts_at, ends_at, service_ids FROM maintenance_windows WHERE org_id = $1 AND suppress_alerts AND ends_at > ${at}
    ORDER BY starts_at LIMIT 1000`;

/** The grace of a heartbeat config, read with the same contract as the heartbeat sweep (default 15 min); null when it is invalid. */
function graceOf(kind: unknown, config: unknown): number | null {
  if (kind !== 'heartbeat') return null;
  const parsed = HeartbeatConfig('req').safeParse(config);
  return parsed.success ? parsed.data.grace_min : null;
}

/**
 * The place of an environment as decisionContext and openIncident read it: {archived, in_service}, or null when it is not there. Anything
 * but the booleans that allow an opening refuses it.
 */
function placeOf(value: unknown): EnvPlace {
  return typeof value === 'object' && value !== null
    ? { exists: true, archived: Reflect.get(value, 'archived') !== false, inService: Reflect.get(value, 'in_service') === true }
    : { exists: false, archived: false, inService: false };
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
   * The same statement reads the alert rules (T-339, part 'r'): the company defaults and the override of the environment (T-310 tables,
   * SELECT of dozor_app) with their row versions (`xmin`, a new one for every committed INSERT or UPDATE, so for every change of the
   * rules); a document is sent only when its version is not the `known` one (rules-cache.ts). No round trip of its own.
   */
  async settleLoad(checkId: string, envId: string, limit: number, historyLimit: number, known: KnownStamps | null): Promise<SettleLoad> {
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
                  WHERE r.check_id = $2 AND r.env_id = $3 AND r.round_at = h.at AND r.time >= b.lo AND r.time <= b.hi) END AS results,
              NULL::text AS d_stamp, NULL::jsonb AS d_doc, NULL::text AS o_stamp, NULL::jsonb AS o_doc
         FROM h
       UNION ALL
       SELECT 'r', NULL, NULL, NULL, NULL, NULL,
              d.xmin::text, CASE WHEN d.xmin::text IS DISTINCT FROM $8::text THEN d.defaults END,
              o.xmin::text, CASE WHEN o.xmin::text IS DISTINCT FROM $9::text THEN o.rules END
         FROM (SELECT 1 AS one) AS one
         LEFT JOIN alert_rules d ON d.org_id = $1
         LEFT JOIN alert_rule_overrides o ON o.org_id = $1 AND o.env_id = $3
       UNION ALL
       SELECT 'u', u.at, u.deadline_at, NULL, NULL, NULL, NULL, NULL, NULL, NULL FROM u
       ORDER BY 1, 2`,
      [
        this.#orgId,
        checkId,
        envId,
        limit,
        historyLimit,
        RESULT_LOOKBACK_MS,
        MAX_ROUND_SPAN_MS + RESULT_LOOKBACK_MS,
        known?.defaults ?? null,
        known?.override ?? null,
      ],
    );
    const undecided: SettleLoad['undecided'] = [];
    const history: Round[] = [];
    const doc = (stamp: unknown, value: unknown): StoredRulesDoc => ({ stamp: typeof stamp === 'string' ? stamp : null, doc: value ?? undefined });
    let rules: RulesRead = { defaults: { stamp: null, doc: undefined }, override: { stamp: null, doc: undefined } };
    for (const row of rows) {
      if (row['part'] === 'u') undecided.push({ at: ms(row['at']) ?? Number.NaN, deadlineAt: ms(row['deadline_at']) ?? Number.NaN });
      else if (row['part'] === 'r') rules = { defaults: doc(row['d_stamp'], row['d_doc']), override: doc(row['o_stamp'], row['o_doc']) };
      else {
        const found: unknown = row['results'];
        const results: LocationResult[] = Array.isArray(found)
          ? found.map((r: Record<string, unknown>) => ({ location: String(r['location']), outcome: r['outcome'] as LocationResult['outcome'] }))
          : [];
        history.push(toRound(row, results));
      }
    }
    return { undecided, history, rules };
  }

  /**
   * Everything a decided round reads besides its history, in one round trip (T-222): the open incidents of the environment (oldest
   * first) with the alert row of the check in each, and ONE context row (ctx_part 'c') with the windows (windowsSql), the confirmed
   * dependency graph (only while a check incident is open), the place of the environment, the bindings and the admins of the copy.
   * The context is not repeated on the incident rows: the result has exactly one row more than there are open incidents.
   */
  async decisionContext(checkId: string, envId: string, serviceId: string, at: number): Promise<DecisionContext> {
    const rows = await this.#query(
      `WITH open AS (SELECT ${INCIDENT_COLUMNS} FROM incidents WHERE org_id = $1 AND env_id = $2 AND status <> 'resolved')
       SELECT 'o' AS ctx_part, o.*, a.incident_id AS alert_incident_id, a.wake AS alert_wake, NULL::json AS ctx_windows,
              NULL::json AS ctx_deps, NULL::json AS ctx_place, NULL::json AS ctx_bindings, NULL::json AS ctx_admins
         FROM open o LEFT JOIN incident_alerts a ON a.org_id = $1 AND a.incident_id = o.id AND a.check_id = $3
       UNION ALL
       SELECT 'c', ${INCIDENT_NULLS}, NULL, NULL,
         (SELECT json_agg(json_build_array(floor(extract(epoch FROM w.starts_at) * 1000), floor(extract(epoch FROM w.ends_at) * 1000),
                   w.service_ids) ORDER BY w.starts_at)
            FROM (${windowsSql('$4')}) w),
         CASE WHEN EXISTS (SELECT 1 FROM open WHERE kind = 'check') THEN
           coalesce((SELECT json_agg(json_build_array(service_id, depends_on_id) ORDER BY service_id, depends_on_id)
                       FROM service_deps WHERE org_id = $1 AND confirmed_at IS NOT NULL), '[]'::json) END,
         (SELECT json_build_object('archived', e.archived_at IS NOT NULL, 'in_service',
                   EXISTS (SELECT 1 FROM service_envs se WHERE se.org_id = e.org_id AND se.service_id = $5 AND se.env_id = e.id))
            FROM environments e WHERE e.org_id = $1 AND e.id = $2),
         (SELECT json_agg(json_build_object('policy_id', policy_id, 'service_id', service_id, 'check_kind', check_kind, 'severity', severity))
            FROM policy_bindings WHERE org_id = $1),
         (SELECT json_agg(m.user_id ORDER BY m.role = 'owner' DESC, m.user_id)
            FROM (${adminsSql('$2')}) m)
       ORDER BY ctx_part, started_at, id`,
      [this.#orgId, envId, checkId, date(at), serviceId],
    );
    const first = rows.find((row) => row['ctx_part'] === 'c') ?? {};
    const open = rows.filter((row) => row['ctx_part'] === 'o');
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
      place: placeOf(place),
      bindings: bindings.map((b) => ({
        policyId: String(b['policy_id']),
        serviceId: orNull(b['service_id']),
        checkKind: orNull(b['check_kind']),
        severity: orNull(b['severity']),
      })),
      admins,
    };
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

  /**
   * Windows that suppress alerts and have not ended. A repeating window (`repeat`) is matched by its stored occurrence only: the format
   * of a repeat rule is not fixed by the spec, so no further occurrence is expanded here.
   */
  async windows(at: number): Promise<MaintenanceWindow[]> {
    const rows = await this.#query(windowsSql('$2'), [this.#orgId, date(at)]);
    return rows.map((row) => ({
      startsAt: ms(row['starts_at']) ?? Number.NaN,
      endsAt: ms(row['ends_at']) ?? Number.NaN,
      serviceIds: strings(row['service_ids']),
      suppressAlerts: true,
    }));
  }

  /**
   * The owners and admins of the copy of an incident without a policy (adminsSql). Used by agents/sweep.ts (T-216, agent offline
   * incidents); the engine reads the same query inside decisionContext. Do not remove while sweep.ts calls it.
   */
  async admins(envId: string): Promise<string[]> {
    const rows = await this.#query(adminsSql('$2'), [this.#orgId, envId]);
    return rows.map((row) => String(row['user_id']));
  }

  /**
   * The live policy an incident copies, head and steps in ONE statement (T-275). The API changes a policy in one transaction (the head
   * with its version, then its steps deleted and inserted again, apps/api oncall store updatePolicy); read in two statements of READ
   * COMMITTED, a change committed between them gave the copy version N with the steps of N+1. One statement reads one snapshot, so the
   * copy is all of N or all of N+1. No row lock: a FOR SHARE on the head would hold every PATCH of the policy until the decision commits,
   * and the copy needs a consistent read, not a frozen policy (a change after it is the next incident's copy).
   */
  async policy(policyId: string): Promise<PolicyRows | null> {
    const head = (
      await this.#query(
        `SELECT p.id, p.version, p.repeat_times, p.repeat_pause_min,
                (SELECT COALESCE(json_agg(json_build_object('delay_min', s.delay_min, 'targets', s.targets) ORDER BY s.position), '[]'::json)
                   FROM policy_steps s WHERE s.org_id = p.org_id AND s.policy_id = p.id) AS steps
           FROM escalation_policies p WHERE p.org_id = $1 AND p.id = $2`,
        [this.#orgId, policyId],
      )
    )[0];
    if (head === undefined) return null;
    // json_agg always gives a list of objects. Anything else becomes a step without targets, which openingPolicy refuses (the incident
    // gets the admins' copy and the problem is reported), never a policy that silently lost its steps.
    const listed: unknown = head['steps'];
    const steps = Array.isArray(listed) ? listed.map((row: unknown) => stepOf(row)) : [stepOf(null)];
    return {
      id: String(head['id']),
      version: Number(head['version']),
      repeatTimes: Number(head['repeat_times']),
      repeatPauseMin: Number(head['repeat_pause_min']),
      steps,
    };
  }

  /**
   * T-379: what an opening of `rootServiceId` in `envId` at `startedAt` is linked with (deploy-link.ts candidatesStatement). Run after
   * decide with the fence, in a later statement, so the deploys of requests that held the fence are seen.
   */
  async deployCandidates(envId: string, rootServiceId: string, startedAt: number, windowMs: number): Promise<DeployCandidates> {
    const { sql, values } = candidatesStatement(this.#orgId, envId, rootServiceId, startedAt, windowMs);
    return toCandidates(await this.#query(sql, values));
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
   * storeVerdict for a round core could not judge (T-220): the verdict and the mark `invalid` in one statement, which also reads the mark
   * of the newest decided round before it (the primary key). True: the check was valid before (or is new), so the admins are paged now;
   * false: it was invalid already, the page of the run was sent. `mark` false (no page can go, nobody can act in the place) leaves the check armed. A valid round keeps the default mark and re-arms the page.
   */
  async storeInvalidVerdict(checkId: string, envId: string, at: number, verdict: RoundVerdict, mark = true): Promise<boolean> {
    const rows = await this.#query(
      `WITH prev AS (SELECT invalid FROM check_rounds WHERE org_id = $1 AND check_id = $2 AND env_id = $3 AND at < $4 AND verdict IS NOT NULL
                      ORDER BY at DESC LIMIT 1),
            stored AS (UPDATE check_rounds SET verdict = $5, invalid = $6
                        WHERE org_id = $1 AND check_id = $2 AND env_id = $3 AND at = $4 AND verdict IS NULL RETURNING 1 AS stored)
       SELECT EXISTS (SELECT 1 FROM stored) AS stored, coalesce((SELECT invalid FROM prev), false) AS was_invalid`,
      [this.#orgId, checkId, envId, date(at), verdict, mark],
    );
    if (rows[0]?.['stored'] !== true) throw new EngineConflict('verdict');
    return rows[0]['was_invalid'] !== true;
  }

  /**
   * moveCursor, then storeVerdict, in one round trip (T-222); the same conflicts, the cursor's first. `lockCompany`: the company row is
   * also locked FOR NO KEY UPDATE for the opening that follows (openIncident with `locked`), after the due row and the KEY SHARE as
   * always. The two updates touch only rows of the check, which the due row lock already serialises, so waiting for the company row
   * changes nothing they read. `fence` (only with `lockCompany`, T-379): after the company row, the deploy fence of the root service of
   * the opening (deploy-link.ts fenceCte); deployCandidates runs after this statement.
   */
  async decide(
    checkId: string,
    envId: string,
    expect: number | null,
    set: number,
    verdict: RoundVerdict,
    lockCompany = false,
    fence: { readonly rootServiceId: string } | null = null,
  ): Promise<void> {
    const move =
      expect === null
        ? `INSERT INTO round_cursors (org_id, check_id, env_id, last_round_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING 1 AS moved`
        : `UPDATE round_cursors SET last_round_at = $4 WHERE org_id = $1 AND check_id = $2 AND env_id = $3 AND last_round_at = $6
           RETURNING 1 AS moved`;
    const values: unknown[] = [this.#orgId, checkId, envId, date(set), verdict, ...(expect === null ? [] : [date(expect)])];
    // T-379: an opening that links deploys also fences them (deploy-link.ts): the service_envs rows of the related services, after the
    // company row (the lock order of every opening: due row, company row, then these rows).
    const fenced = lockCompany && fence !== null;
    const ctes = fenced
      ? `,
            org AS MATERIALIZED (SELECT 1 AS found FROM orgs WHERE id = $1 FOR NO KEY UPDATE),
            ${fenceCte('$3', params(values, fence.rootServiceId)[0] ?? '', 'org')}`
      : '';
    const lock = fenced
      ? ', EXISTS (SELECT 1 FROM org) AS locked, (SELECT count(*) FROM fence) AS fenced'
      : lockCompany
        ? ', EXISTS (SELECT 1 FROM orgs WHERE id = $1 FOR NO KEY UPDATE) AS locked'
        : '';
    const rows = await this.#query(
      `WITH moved AS (${move}),
            stored AS (UPDATE check_rounds SET verdict = $5 WHERE org_id = $1 AND check_id = $2 AND env_id = $3 AND at = $4 AND verdict IS NULL
                       RETURNING 1 AS stored)${ctes}
       SELECT EXISTS (SELECT 1 FROM moved) AS moved, EXISTS (SELECT 1 FROM stored) AS stored${lock}`,
      values,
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
   * T-279: the place the engine judged (decisionContext) was read BEFORE the company row was granted; an archive (or a change of the
   * services of the environment) takes that row before it writes, so the same statement reads the place again after the lock (OPENING_PLACE)
   * and inserts the incident only where openingRefusal would open it. The events, the alert row and the outbox rows are inserted only with
   * the incident (they select from `inc`): a refused opening writes nothing.
   * T-378 `realtime`: the `incident.opened` event of the panel is one more row of the same statement (realtime.ts), with the number the
   * insert took; null: none (a payload the contract refuses is logged and left out, the opening goes on).
   */
  async openIncident(
    n: NewIncident,
    events: IncidentChange['events'],
    alert: AlertUpsert,
    payloads: readonly NotifyPayload[],
    fed: { readonly checkId: string; readonly envId: string },
    locked = false,
    realtime: RealtimeStamp | null = null,
  ): Promise<Opened> {
    // Only a new alert row is inserted here; the engine takes the old path for any other.
    if (!alert.isNew) throw new RangeError('openIncident inserts a new alert row only');
    // T-196: the events at the engine clock (eventAt), every instant checked before anything is written.
    const instants = events.map(eventAt);
    if (!locked) await this.#query('SELECT 1 AS locked FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [this.#orgId]);
    const values = incidentValues(this.#orgId, n);
    const parts = [
      `place AS MATERIALIZED (${OPENING_PLACE})`,
      `inc AS (${INCIDENT_INTO} SELECT ${INCIDENT_ROW} WHERE EXISTS (SELECT 1 FROM place WHERE NOT archived AND in_service)
               RETURNING ${INCIDENT_COLUMNS}, number)`,
    ];
    const opened = realtime === null ? null : incidentPayload(this.#orgId, 'incident.opened', n.incident, realtime);
    if (opened !== null) parts.push(`rt AS (${realtimeInsert(params(values, opened)[0] ?? '', 'inc.number', 'inc')})`);
    if (events.length > 0) {
      const tuples = events.map((event, i) => {
        const [id, type, actor, data, at] = params(values, this.#newId(), event.type, event.actorId, JSON.stringify(event.data), instants[i]);
        return `(${id}::uuid, ${type}::text, ${actor}::uuid, ${data}::jsonb, ${at}::timestamptz)`;
      });
      // The columns of a VALUES list keep their default names (column1, ...): the sql guard reads `v (` as a call of a function v.
      parts.push(
        `ev AS (INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data, at)
                SELECT $1, v.column1, inc.id, v.column2, v.column3, v.column4, v.column5 FROM inc, (VALUES ${tuples.join(', ')}) AS v)`,
      );
    }
    const [incidentId, checkId, at, wake] = params(values, alert.incidentId, alert.checkId, date(alert.at), alert.wake);
    parts.push(
      `al AS (INSERT INTO incident_alerts (org_id, incident_id, check_id, first_at, last_at, count, wake)
              SELECT $1, ${incidentId}::uuid, ${checkId}::uuid, ${at}::timestamptz, ${at}::timestamptz, 1, ${wake}::text FROM inc)`,
    );
    if (payloads.length > 0) {
      const tuples = payloads.map((payload) => `(${params(values, JSON.stringify(payload))[0] ?? ''}::jsonb)`);
      parts.push(`ob AS (INSERT INTO outbox (org_id, kind, payload) SELECT $1, 'notify', v.column1 FROM inc, (VALUES ${tuples.join(', ')}) AS v)`);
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
       SELECT 'i' AS part, number, ${INCIDENT_COLUMNS}, NULL::json AS place FROM inc
       UNION ALL
       SELECT 'f', NULL, ${INCIDENT_COLUMNS}, NULL FROM fed
       UNION ALL
       SELECT 'p', NULL, ${INCIDENT_NULLS}, (SELECT json_build_object('archived', archived, 'in_service', in_service) FROM place)`,
      values,
    );
    const created = rows.find((row) => row['part'] === 'i');
    // The new incident as fedBy would read it after the insert: open, in the environment, the check's own or holding its alert row.
    const feeds = (row: Row): boolean =>
      String(row['env_id']).toLowerCase() === fed.envId.toLowerCase() &&
      row['status'] !== 'resolved' &&
      ((row['kind'] === 'check' && row['root_check_id'] === fed.checkId) || (alert.checkId === fed.checkId && alert.incidentId === row['id']));
    const found = rows
      .filter((row) => row['part'] === 'f' || (row === created && feeds(row)))
      .map(toIncident)
      .sort(byId);
    const refusal = openingRefusal(placeOf(rows.find((row) => row['part'] === 'p')?.['place']));
    if (created !== undefined) return { opened: true, number: Number(created['number']), fed: found };
    // The insert is guarded by the same place: a place that allows it with nothing inserted is a defect, never a silent non-opening.
    if (refusal === null) throw new Error('an opening its place allows inserted no incident');
    return { opened: false, refusal, fed: found };
  }

  /**
   * Inserts a new incident (INCIDENT_INTO, INCIDENT_ROW) after locking the company row FOR NO KEY UPDATE in its own statement, so the next number
   * cannot be taken twice; the lock does not conflict with the KEY SHARE of foreign-key inserts. The unique index one_open_per_check
   * is the precondition of a check opening (a violation is a conflict). Used by agents/sweep.ts (T-216, agent offline incidents); the
   * engine opens with openIncident. Do not remove while sweep.ts calls it.
   * T-238 (the race of T-279 for the sweep): the insert reads its environment again in its own statement, after the company row was
   * granted (an archive takes that row first), and inserts nothing in an environment that is archived or gone: null, the caller writes
   * no events and no page for it.
   * T-378 `realtime` (opt-in, the agent sweep does not pass it yet): the `incident.opened` event in the statement of the insert, with
   * its number; null: none.
   */
  async insertIncident(n: NewIncident, realtime: RealtimeStamp | null = null): Promise<number | null> {
    await this.#query('SELECT 1 AS locked FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [this.#orgId]);
    const values = incidentValues(this.#orgId, n);
    const insert = `${INCIDENT_INTO} SELECT ${INCIDENT_ROW} WHERE EXISTS (${LIVE_ENV}) RETURNING number`;
    const opened = realtime === null ? null : incidentPayload(this.#orgId, 'incident.opened', n.incident, realtime);
    const sql =
      opened === null
        ? insert
        : `WITH inc AS (${insert}), rt AS (${realtimeInsert(params(values, opened)[0] ?? '', 'inc.number', 'inc')}) SELECT number FROM inc`;
    const row = (await this.#query(sql, values))[0];
    return row === undefined ? null : Number(row['number']);
  }

  /**
   * The conditional UPDATE of one change and its events. T-378 `realtime`: the event of the change for the panel (realtime.ts
   * changeEventType: resolved, acked, escalated or updated, about the row after the change) is written by the same UPDATE statement, so
   * a conflict writes none; null: no event (a payload the contract refuses is logged and left out, the change goes on).
   */
  async applyChange(change: Pick<IncidentChange, 'incidentId' | 'patch' | 'expect' | 'events' | 'incident'>, realtime: RealtimeStamp | null): Promise<void> {
    const { sql, values } = changeStatementWithEvent(this.#orgId, change, realtime);
    if ((await this.#query(sql, values)).length === 0) throw new EngineConflict('incident');
    await this.appendEvents(change.incidentId, change.events);
  }

  /** Inserts the events of an incident at their own instants (engineEventsStatement); returns their ids in the order of `events`. */
  async appendEvents(incidentId: string, events: IncidentChange['events']): Promise<string[]> {
    const ids: string[] = [];
    const statement = engineEventsStatement(this.#orgId, incidentId, events, () => {
      const id = this.#newId();
      ids.push(id);
      return id;
    });
    if (statement !== null) await this.#query(statement.sql, statement.values);
    return ids;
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
    // The shared statement text (T-240); like before, the payload is not checked against the notifier's schema here.
    for (const payload of payloads) {
      const { sql, values } = notifyOutboxStatement(this.#orgId, payload);
      await this.#query(sql, values);
    }
  }

  /** The page of the company admins about a round with invalid input (notifier source round_invalid); one row per call. */
  async notifyRoundInvalid(payload: RoundInvalid): Promise<void> {
    await this.#query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb)", [this.#orgId, JSON.stringify(payload)]);
  }
}
