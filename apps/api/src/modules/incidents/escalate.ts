// A person escalates an incident (POST /incidents/{id}/escalate, a push or Telegram ESCALATE action). The API cannot import apps/worker,
// so this is the worker's Escalator.manual (apps/worker/src/escalation/escalator.ts, store.ts, params.ts of T-051) rebuilt with the
// SAME rules and the same statements: the company row under KEY SHARE, the incident row under FOR NO KEY UPDATE (waiting, never SKIP
// LOCKED), core/oncall lookupStep in the copy of the policy (Q-56 A), core/incidents `escalate` (byPerson), and ONE conditional UPDATE
// with its events and one outbox row per "notified" event. escalate.test.ts mirrors the worker's escalator tests case by case, so a
// drift of either side shows as a failing vector. Changing a parameter below is a product decision: change both places.
import {
  brokenColumn,
  escalate,
  type EscalateInput,
  type EscalateNoChange,
  type EscalateParams,
  type EscalationStep,
  type Incident,
  type IncidentChange,
  type IncidentEventDraft,
  isSuppressWhen,
  type MaintenanceWindow,
  SPEAKING,
  type SuppressWhen,
} from '@dozor/core/incidents';
import { lookupStep, OnCallError } from '@dozor/core/oncall';
import { isUuid } from '@dozor/database/client';
import { changeStatement, eventsStatement, INCIDENT_COLUMNS, ms, notificationsOf, type NotifyStamp, outboxStatement, type Row, toIncident } from './rows.ts';

export type Query = (sql: string, values?: readonly unknown[]) => Promise<Row[]>;

/** The clock of the database, in the decision's transaction (the worker's CLOCK_SQL: agents/sweep.ts, the API's agents/incidents.ts). */
export const CLOCK_SQL = "SELECT date_trunc('milliseconds', statement_timestamp()) AS now_at";

/**
 * T-299: the decision instant of a person's escalation or opening is the database clock, read in the decision's transaction after the
 * locks it waited for (as the worker's agent offline sweep): escalate_at, the events and the `at` stamp of its messages use this ONE
 * clock, never the API process's. A database that answers no time is a defect: the request rolls back.
 */
export async function decisionClock(query: Query): Promise<number> {
  const [clock] = await query(CLOCK_SQL);
  const now = ms(clock?.['now_at']);
  if (now === null || !Number.isFinite(now)) throw new RangeError('the database returned no clock');
  return now;
}

/** Q-85 (4): see apps/worker/src/escalation/params.ts ManualNeverTold. */
export type ManualNeverTold = 'step_only' | 'first_notice_and_step';

export interface ManualParams {
  readonly escalate: EscalateParams;
  readonly suppressWhen: SuppressWhen;
  readonly manualNeverTold: ManualNeverTold;
}

/**
 * INTERIM values, the same as INTERIM_ESCALATION_PARAMS of the worker (DECISIONS 2026-12-05, T-051): every field equal, so a press in
 * the API and a timer step in the worker decide one incident alike. escalate.test.ts pins each value.
 */
export const INTERIM_MANUAL_PARAMS: ManualParams = Object.freeze({
  escalate: Object.freeze({
    // Q-29 open: the engine's value (a window mutes an incident opened before it).
    muteExistingDuringWindow: true,
    // Q-29 open: the engine's value (the label is lifted when the window ends and the failure goes on).
    onWindowEnd: 'lift_and_notify' as const,
    whileDeletedCheck: 'keep' as const,
    whileNoData: 'keep' as const,
    recheckMs: 60_000,
    // Q-40, owner 2026-12-03: an acknowledged incident may be escalated by hand at any time.
    manualWhenAcknowledged: 'allow' as const,
    // Q-89 open (T-051): a person's explicit action pages, also while the incident is muted.
    manualWhileMuted: 'allow' as const,
  }),
  suppressWhen: 'all_services' as const,
  // Q-85 (4) open: core byPerson as it is, the next step only.
  manualNeverTold: 'step_only' as const,
});

export function manualParamsProblem(params: ManualParams): string | null {
  const manual: unknown = params.manualNeverTold;
  if (manual !== 'step_only' && manual !== 'first_notice_and_step') return 'manualNeverTold';
  if (!isSuppressWhen(params.suppressWhen)) return 'suppressWhen';
  return null;
}

/** The worker's ManualOutcome; the controller maps it to the answer. */
export type ManualOutcome =
  | { readonly kind: 'escalated'; readonly index: number; readonly restart: boolean; readonly firstNotice: boolean; readonly messages: number }
  | { readonly kind: 'unchanged'; readonly reason: EscalateNoChange }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'refused'; readonly code: 'illegal_transition' | 'index_mismatch' }
  | { readonly kind: 'invalid'; readonly field: string };

type Lookup = { readonly step: EscalationStep | null } | { readonly field: string };

/** core/oncall lookupStep; a copy that cannot be used is a field to report, never "the plan ended". */
export function lookupFor(snapshot: unknown, index: number, planBase: number): Lookup {
  try {
    const found = lookupStep(snapshot, index, { planBase });
    return { step: found === null ? null : { index: found.index, afterMs: found.afterMs, gapMs: found.gapMs } };
  } catch (error) {
    if (error instanceof OnCallError) return { field: `policy.${error.code}.${error.field}` };
    throw error;
  }
}

/** The timer commands of a decision are only what escalate_at becomes (the worker's timerProblem). */
export function timerProblem(change: Pick<IncidentChange, 'incidentId' | 'patch' | 'timers'>): string | null {
  if (change.timers.some((t) => t.incidentId !== change.incidentId)) return 'timer of another incident';
  const scheduled = change.timers.filter((t) => t.kind === 'schedule');
  if (scheduled.length > 1) return 'several timers';
  const at = change.patch.escalateAt;
  if (scheduled.length === 1) return scheduled[0]?.at === at ? null : 'timer differs from escalate_at';
  if (change.timers.length > 0 && at !== null) return 'cancel keeps escalate_at';
  return null;
}

/** A conditional UPDATE that matched no row: the row changed under a lock it should have held (a defect, the request rolls back). */
export class IncidentConflict extends Error {
  constructor() {
    super('incident row changed under its lock');
    this.name = 'IncidentConflict';
  }
}

export async function shareCompany(query: Query, orgId: string): Promise<boolean> {
  return (await query('SELECT 1 AS found FROM orgs WHERE id = $1 FOR KEY SHARE', [orgId])).length > 0;
}

export interface LockedIncident {
  readonly incident: Incident;
  readonly snapshot: unknown;
}

/** The incident row under FOR NO KEY UPDATE, waiting for another holder (a person's action never skips). */
export async function lockIncident(query: Query, orgId: string, incidentId: string): Promise<LockedIncident | null> {
  if (!isUuid(incidentId)) return null;
  const rows = await query(`SELECT ${INCIDENT_COLUMNS}, escalation_policy_snapshot FROM incidents WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE`, [orgId, incidentId]);
  const row = rows[0];
  return row === undefined ? null : { incident: toIncident(row), snapshot: row['escalation_policy_snapshot'] };
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []);

/** Windows that suppress alerts and have not ended (the worker's IncidentStore.windows). */
export async function windows(query: Query, orgId: string, at: number): Promise<MaintenanceWindow[]> {
  const rows = await query(
    `SELECT starts_at, ends_at, service_ids FROM maintenance_windows
        WHERE org_id = $1 AND suppress_alerts AND ends_at > $2 ORDER BY starts_at LIMIT 1000`,
    [orgId, new Date(at)],
  );
  return rows.map((row) => ({ startsAt: ms(row['starts_at']) ?? Number.NaN, endsAt: ms(row['ends_at']) ?? Number.NaN, serviceIds: strings(row['service_ids']), suppressAlerts: true }));
}

async function plainIncident(query: Query, orgId: string, id: string): Promise<Incident | null> {
  const rows = await query(`SELECT ${INCIDENT_COLUMNS} FROM incidents WHERE org_id = $1 AND id = $2`, [orgId, id]);
  const row = rows[0];
  return row === undefined ? null : toIncident(row);
}

async function checkState(query: Query, orgId: string, incident: Incident): Promise<{ deleted: boolean; noData: boolean }> {
  const checkId = incident.rootCheckId;
  if (incident.kind !== 'check' || checkId === null || !isUuid(checkId)) return { deleted: false, noData: false };
  const rows = await query(
    `SELECT EXISTS (SELECT 1 FROM checks c
                      JOIN service_envs se ON se.org_id = c.org_id AND se.service_id = c.service_id AND se.env_id = $3 AND se.enabled
                     WHERE c.org_id = $1 AND c.id = $2 AND (c.env_ids IS NULL OR $3::uuid = ANY (c.env_ids))) AS present,
            (SELECT verdict FROM check_rounds WHERE org_id = $1 AND check_id = $2 AND env_id = $3 AND verdict IS NOT NULL
              ORDER BY at DESC LIMIT 1) AS verdict`,
    [orgId, checkId, incident.envId],
  );
  const row = rows[0] ?? {};
  return { deleted: row['present'] !== true, noData: row['verdict'] === 'blind' };
}

export interface ManualEscalation {
  readonly query: Query;
  readonly orgId: string;
  readonly incidentId: string;
  readonly actorId: string;
  /**
   * The request's clock. NOT used since T-299: the decision instant is the database clock (decisionClock). Optional only so the
   * controller, which still passes it, compiles; dropping it there is a follow-up outside T-299.
   */
  readonly now?: number;
  readonly params: ManualParams;
  readonly newId: () => string;
  /** The escalation level the person saw; another level by now answers unchanged/already_applied. */
  readonly expectLevel?: number;
  readonly warn?: (event: string, fields: Readonly<Record<string, unknown>>) => void;
}

/**
 * Escalator.manual of the worker, statement for statement, decided at the database clock (decisionClock, read under the incident lock);
 * its messages carry that instant and the plan base (T-299). The caller writes the audit entry in the same transaction.
 */
export async function manualEscalate(m: ManualEscalation): Promise<ManualOutcome> {
  const { query, orgId, incidentId, expectLevel } = m;
  const problem = manualParamsProblem(m.params);
  if (problem !== null) return { kind: 'invalid', field: `params.${problem}` };
  if (expectLevel !== undefined && !(Number.isSafeInteger(expectLevel) && expectLevel >= 0)) return { kind: 'invalid', field: 'expectLevel' };
  if (!(await shareCompany(query, orgId))) return { kind: 'not_found' };
  const locked = await lockIncident(query, orgId, incidentId);
  if (locked === null) return { kind: 'not_found' };
  const { incident } = locked;
  const broken = brokenColumn(incident, ...SPEAKING);
  if (broken !== null) return { kind: 'invalid', field: broken };
  if (incident.status === 'resolved') return { kind: 'refused', code: 'illegal_transition' };
  if (expectLevel !== undefined && incident.escalationLevel !== expectLevel) return { kind: 'unchanged', reason: 'already_applied' };
  const now = await decisionClock(query);
  let looked = lookupFor(locked.snapshot, incident.escalationLevel + 1, incident.planBase);
  const restart = !('field' in looked) && looked.step === null;
  if (restart) looked = lookupFor(locked.snapshot, incident.escalationLevel + 1, incident.escalationLevel + 1);
  if ('field' in looked) return { kind: 'invalid', field: looked.field };
  const neverTold = incident.lastStepAt === null && incident.lastNotifiedAt === null;
  const root = incident.groupedInto === null ? null : await plainIncident(query, orgId, incident.groupedInto);
  const state = await checkState(query, orgId, incident);
  const input: EscalateInput = {
    mute: { windows: await windows(query, orgId, now), serviceIds: incident.rootServiceId === null ? [] : [incident.rootServiceId], suppressWhen: m.params.suppressWhen },
    root,
    checkDeleted: state.deleted,
    checkNoData: state.noData,
    params: m.params.escalate,
    at: now,
    trigger: { kind: 'manual', actorId: m.actorId },
    step: looked.step,
    ...(restart ? { restart: true } : {}),
  };
  const result = escalate(incident, input);
  if (result.kind !== 'error' && result.warnings.length > 0) m.warn?.('escalation.warnings', { orgId, incidentId, warnings: result.warnings });
  switch (result.kind) {
    case 'error':
      if (result.error.code === 'invalid_input') return { kind: 'invalid', field: result.error.field ?? result.error.code };
      return { kind: 'refused', code: result.error.code };
    case 'no_change':
      return { kind: 'unchanged', reason: result.reason };
    case 'rearm':
    case 'stop':
      throw new Error(`manual escalation got a timer result: ${result.kind}`);
    case 'changed': {
      const firstNotice = neverTold && m.params.manualNeverTold === 'first_notice_and_step';
      const step0: IncidentEventDraft = { type: 'notified', at: now, actorId: null, data: { reason: 'first_notice' } };
      const change = firstNotice ? { ...result, events: [step0, ...result.events] } : result;
      // The plan base after the decision (a restart stores a new one), as the worker's escalator stamps change.incident.planBase.
      const messages = await writeChange(query, orgId, change, m.newId, true, m.warn, { planBase: result.incident.planBase, at: true });
      return { kind: 'escalated', index: result.incident.escalationLevel, restart, firstNotice, messages };
    }
  }
}

/**
 * The conditional UPDATE with its events, then (when `send`) one outbox row per "notified" event. Returns the outbox rows written.
 * `stamp` (rows.ts NotifyStamp): only a caller that decided at the database clock passes `at: true` (manualEscalate); a caller without
 * one (release.ts) writes unstamped rows and the fan-out reads their created_at and the stored plan base.
 */
export async function writeChange(
  query: Query,
  orgId: string,
  change: IncidentChange,
  newId: () => string,
  send: boolean,
  warn?: (event: string, fields: Readonly<Record<string, unknown>>) => void,
  stamp?: NotifyStamp,
): Promise<number> {
  const problem = timerProblem(change);
  if (problem !== null) throw new Error(`escalation timer defect: ${problem}`);
  const update = changeStatement(orgId, change);
  if ((await query(update.sql, update.values)).length === 0) throw new IncidentConflict();
  const events = eventsStatement(orgId, change.incidentId, change.events, newId);
  if (events !== null) await query(events.sql, events.values);
  if (!send) return 0;
  const payloads = notificationsOf(
    { incidentId: change.incidentId, envId: change.incident.envId, severity: change.incident.severity, events: change.events, ...(stamp === undefined ? {} : { stamp }) },
    (reason) => warn?.('escalation.unknown_notify_reason', { reason }),
  );
  for (const payload of payloads) {
    const insert = outboxStatement(orgId, payload);
    await query(insert.sql, insert.values);
  }
  return payloads.length;
}
