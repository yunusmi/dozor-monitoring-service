// Rows of the incident tables as core/incidents reads them, and the statements that write its decisions. Pure: no database here.
import type {
  ExpectKey,
  Incident,
  IncidentChange,
  IncidentEventDraft,
  PatchKey,
  Round,
  RoundVerdict,
} from '@dozor/core/incidents';

/**
 * A list of plain column names, checked when the module loads (T-267): a name that is not a bare identifier (an expression, a
 * qualified or quoted name, a comma) throws, so a list that the NULL row (nullsFor) or a reader could miscount never ships.
 */
export function columnList(names: readonly string[]): readonly string[] {
  if (names.length === 0) throw new Error('a column list is empty');
  for (const name of names) {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`not a bare column name: ${JSON.stringify(name.slice(0, 80))}`);
  }
  if (new Set(names).size !== names.length) throw new Error('a column list repeats a name');
  return Object.freeze([...names]);
}

/** One NULL per column of the list: the filler row of a UNION ALL with the columns (incidents/store.ts). */
export const nullsFor = (names: readonly string[]): string => names.map(() => 'NULL').join(', ');

/** The columns of core Incident (the copy of the policy is read apart: it is large and only the own incident needs it). */
export const INCIDENT_COLUMN_NAMES = columnList([
  'id',
  'kind',
  'env_id',
  'root_check_id',
  'root_service_id',
  'agent_id',
  'severity',
  'status',
  'started_at',
  'acked_at',
  'acked_by',
  'resolved_at',
  'escalated',
  'escalation_level',
  'escalation_plan_base',
  'last_notified_at',
  'last_step_at',
  'last_alert_at',
  'escalate_at',
  'escalation_waits',
  'maintenance',
  'grouped_into',
  'opened_round_at',
  'closed_round_at',
]);

/** INCIDENT_COLUMN_NAMES as a select list. */
export const INCIDENT_COLUMNS = INCIDENT_COLUMN_NAMES.join(', ');

/** One NULL per column of INCIDENT_COLUMNS, counted from the names, never from the text. */
export const INCIDENT_NULLS = nullsFor(INCIDENT_COLUMN_NAMES);

type Row = Readonly<Record<string, unknown>>;

/** A timestamp column; anything that is not one becomes NaN, so core sees a broken column instead of a value. */
export function ms(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.getTime() : Number.NaN;
}

const idOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** The row as core reads it. A broken value is passed on as it is (core checks every column it reads). */
export function toIncident(row: Row): Incident {
  return {
    id: row['id'] as string,
    kind: row['kind'] as Incident['kind'],
    envId: row['env_id'] as string,
    rootCheckId: idOrNull(row['root_check_id']),
    rootServiceId: idOrNull(row['root_service_id']),
    agentId: idOrNull(row['agent_id']),
    severity: row['severity'] as Incident['severity'],
    status: row['status'] as Incident['status'],
    startedAt: ms(row['started_at']) ?? Number.NaN,
    ackedAt: ms(row['acked_at']),
    ackedBy: idOrNull(row['acked_by']),
    resolvedAt: ms(row['resolved_at']),
    escalated: row['escalated'] as boolean,
    escalationLevel: row['escalation_level'] as number,
    planBase: row['escalation_plan_base'] as number,
    lastNotifiedAt: ms(row['last_notified_at']),
    lastStepAt: ms(row['last_step_at']),
    lastAlertAt: ms(row['last_alert_at']),
    escalateAt: ms(row['escalate_at']),
    escalationWaits: (row['escalation_waits'] ?? null) as Incident['escalationWaits'],
    maintenance: row['maintenance'] as boolean,
    groupedInto: idOrNull(row['grouped_into']),
    openedRoundAt: ms(row['opened_round_at']),
    closedRoundAt: ms(row['closed_round_at']),
  };
}

export const PATCH_COLUMNS: Readonly<Record<PatchKey, string>> = {
  status: 'status',
  ackedAt: 'acked_at',
  ackedBy: 'acked_by',
  resolvedAt: 'resolved_at',
  escalated: 'escalated',
  escalationLevel: 'escalation_level',
  planBase: 'escalation_plan_base',
  escalateAt: 'escalate_at',
  escalationWaits: 'escalation_waits',
  lastNotifiedAt: 'last_notified_at',
  lastStepAt: 'last_step_at',
  lastAlertAt: 'last_alert_at',
  severity: 'severity',
  maintenance: 'maintenance',
  groupedInto: 'grouped_into',
  closedRoundAt: 'closed_round_at',
};

const TIME_KEYS: ReadonlySet<PatchKey> = new Set<PatchKey>([
  'ackedAt',
  'resolvedAt',
  'escalateAt',
  'lastNotifiedAt',
  'lastStepAt',
  'lastAlertAt',
  'closedRoundAt',
]);

/** The value of a column as the driver takes it: instants of core (epoch ms) become dates. */
export function columnValue(key: PatchKey, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  return TIME_KEYS.has(key) && typeof value === 'number' ? new Date(value) : value;
}

export interface Statement {
  readonly sql: string;
  readonly values: unknown[];
}

/**
 * The ONE conditional UPDATE of a decision (core types.ts, Expect): the patch, on the row that still holds every value the decision
 * was made against. Zero rows returned is a conflict. Keys are written in a fixed order, so the text does not depend on the decision.
 */
export function changeStatement(orgId: string, change: Pick<IncidentChange, 'incidentId' | 'patch' | 'expect'>): Statement {
  const values: unknown[] = [orgId, change.incidentId];
  const param = (value: unknown): string => {
    values.push(value);
    return `$${values.length}`;
  };
  const keys = (Object.keys(PATCH_COLUMNS) as PatchKey[]).filter((key) => change.patch[key] !== undefined);
  // A decision always changes something; an empty patch still has to prove its expectations, so it writes the status back.
  const set =
    keys.length === 0
      ? ['status = status']
      : keys.map((key) => `${PATCH_COLUMNS[key]} = ${param(columnValue(key, change.patch[key]))}`);
  const expected = (Object.keys(PATCH_COLUMNS) as PatchKey[]).filter((key): key is ExpectKey => key in change.expect);
  const where = expected.map(
    (key) => `${PATCH_COLUMNS[key]} IS NOT DISTINCT FROM ${param(columnValue(key, change.expect[key]))}`,
  );
  return {
    sql: `UPDATE incidents SET ${set.join(', ')} WHERE org_id = $1 AND id = $2${where.map((w) => ` AND ${w}`).join('')} RETURNING id`,
    values,
  };
}

/** One INSERT of the events of a decision; `at` is the time of the database (the column default). */
export function eventsStatement(
  orgId: string,
  incidentId: string,
  events: readonly IncidentEventDraft[],
  newId: () => string,
): Statement | null {
  if (events.length === 0) return null;
  const values: unknown[] = [orgId, incidentId];
  const tuples = events.map((event) => {
    values.push(newId(), event.type, event.actorId, JSON.stringify(event.data));
    const n = values.length;
    return `($1, $${n - 3}, $2, $${n - 2}, $${n - 1}, $${n}::jsonb)`;
  });
  return {
    sql: `INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ${tuples.join(', ')}`,
    values,
  };
}

// ---- rounds ------------------------------------------------------------------------------------------------------------------

/** A stored round with the results of its locations (the results only matter while it is undecided). */
export function toRound(row: Row, results: Round['results']): Round {
  return {
    at: ms(row['at']) ?? Number.NaN,
    deadlineAt: ms(row['deadline_at']) ?? Number.NaN,
    // Read as stored; core refuses a malformed list or verdict (the round is then blind in the history, or "invalid" as the current one).
    expected: Array.isArray(row['expected']) ? (row['expected'] as Round['expected']) : [],
    results,
    verdict: (row['verdict'] ?? null) as RoundVerdict | null,
  };
}
