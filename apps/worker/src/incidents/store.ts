// Every statement of the incident engine, in the tenant scope of the result writer (dozor_app, app.org_id set, RLS). Every query also
// names org_id: a tenant query relies on the scope, not on RLS alone. Writes that a decision makes against values it read are
// conditional (core/incidents Expect); zero rows is an EngineConflict.
import { HeartbeatConfig } from '@dozor/contracts/common';
import type { Row } from '@dozor/database/client';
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
      `SELECT c.id, c.service_id, s.name AS service_name, c.kind, c.severity, c.run_from, c.interval_s, c.timeout_ms, c.flap_n, c.flap_m,
              c.min_locations, CASE WHEN c.kind = 'heartbeat' THEN c.config END AS heartbeat_config
         FROM checks c JOIN services s ON s.org_id = c.org_id AND s.id = c.service_id
        WHERE c.org_id = $1 AND c.id = $2`,
      [this.#orgId, checkId],
    );
    const row = rows[0];
    if (row === undefined) return null;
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

