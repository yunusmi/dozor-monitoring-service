// The realtime events of incident changes made by the worker (T-378): the engine (openings, closings, updates, groupings, lifts,
// repeats), the escalation timer (steps, rearms, stops, a note to the admins), the janitor (orphan and age closings) and, through the
// engine, the heartbeat sweep and the round sweep. Every event is an outbox row of kind `realtime` (notifier/realtime/README.md) written
// IN THE STATEMENT of the change it reports, so it exists if and only if that change commits: a conflict, a rollback or a redelivered
// result that changes nothing writes none, and a change that commits writes exactly one. No statement is added to a transaction.
//
// The event carries `number`, which no decision reads (INCIDENT_COLUMNS has none): the payload is checked here with a placeholder number
// (the largest one, so the size bound holds for every real number) and the statement puts the stored number in its place
// (jsonb_set ... to_jsonb(number)). The relay reads every payload again with the rules of the API relay before it publishes it.
//
// A hint for the panel never costs a change: an event the contract refuses is logged (`realtime.event_refused {code, type}`, never a
// value) and the change is written without it, as writeRealtimeHints does.
import type { Incident, IncidentChange } from '@dozor/core/incidents';
import type { Logger } from '../logger.ts';
import { REALTIME_KIND, RealtimeEventError, realtimePayload } from '../notifier/realtime/event.ts';
import { changeStatement, type Statement } from './rows.ts';

/** The realtime types of a change of the incident row (incident.event is a timeline entry without one). */
export type IncidentRowEvent = 'incident.opened' | 'incident.updated' | 'incident.acked' | 'incident.escalated' | 'incident.resolved';

/** When and with which logger the event of a change is written: the decision instant as it went into the rows. */
export interface RealtimeStamp {
  /** Epoch ms of the decision (the engine's or the timer's `now`, the janitor's database clock). */
  readonly at: number;
  readonly logger: Logger;
}

/** The number the payload is checked with before the statement puts the stored one in (the largest, for the size bound). */
export const NUMBER_PLACEHOLDER = Number.MAX_SAFE_INTEGER;

/** An instant as the contract's timestamp; an invalid one gives a text the contract refuses (the event is then logged and left out). */
export function realtimeAt(ms: number): string {
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : 'invalid';
}

/**
 * The type of the event of one change of an existing incident: resolved when the change closes it, acked when it acknowledges it,
 * escalated when a step of the plan was sent (an `escalated` event), otherwise updated (severity, the label, a grouping, a repeat, a
 * rearm or a stop of the timer: every column the panel shows).
 */
export function changeEventType(change: Pick<IncidentChange, 'patch' | 'events'>): Exclude<IncidentRowEvent, 'incident.opened'> {
  if (change.patch.status === 'resolved') return 'incident.resolved';
  if (change.patch.status === 'acknowledged') return 'incident.acked';
  if (change.events.some((event) => event.type === 'escalated')) return 'incident.escalated';
  return 'incident.updated';
}

/**
 * The checked outbox payload (`{v: 1, event}`, JSON) of an event about `incident` as it is after the change, with NUMBER_PLACEHOLDER
 * as its number; null when the contract refuses it (logged, never a value).
 */
export function incidentPayload(
  orgId: string,
  type: IncidentRowEvent,
  incident: Pick<Incident, 'id' | 'envId' | 'status' | 'severity'>,
  stamp: RealtimeStamp,
): string | null {
  const event = {
    type,
    org_id: orgId,
    env_id: incident.envId,
    at: realtimeAt(stamp.at),
    data: { incident_id: incident.id, number: NUMBER_PLACEHOLDER, status: incident.status, severity: incident.severity },
  };
  return checked(orgId, event, type, stamp.logger);
}

function checked(orgId: string, event: unknown, type: string, logger: Logger): string | null {
  try {
    return JSON.stringify(realtimePayload(orgId, event));
  } catch (error) {
    if (!(error instanceof RealtimeEventError)) throw error;
    logger.error('realtime.event_refused', error, { code: error.code, type });
    return null;
  }
}

/**
 * The INSERT of one realtime row of company `$1` (a CTE of the statement of the change): `payload` is the parameter of a payload of
 * incidentPayload, `number` the expression of the stored number over the rows of `from` (one row: one event).
 */
export function realtimeInsert(payload: string, number: string, from: string): string {
  return `INSERT INTO outbox (org_id, kind, payload)
            SELECT $1, '${REALTIME_KIND}', jsonb_set(${payload}::jsonb, '{event,data,number}', to_jsonb(${number})) FROM ${from}`;
}

const UPDATE_HEAD = 'UPDATE incidents ';
const UPDATE_TAIL = ' RETURNING id';

/**
 * The ONE conditional UPDATE of a change (rows.ts changeStatement) with its realtime row in the same statement: the row is inserted
 * only when the UPDATE matched (zero rows, the conflict, inserts nothing), and it takes the number of the updated row (the snapshot of
 * the statement: the number never changes). Returns the id of the updated row like changeStatement. `payload` null: the plain UPDATE.
 */
export function changeWithEvent(orgId: string, change: Pick<IncidentChange, 'incidentId' | 'patch' | 'expect'>, payload: string | null): Statement {
  const update = changeStatement(orgId, change);
  if (payload === null) return update;
  // The shape this wraps; another one is a defect of the shared statement, never a silent change without its event.
  if (!update.sql.startsWith(UPDATE_HEAD) || !update.sql.endsWith(UPDATE_TAIL)) throw new Error('the incident change statement has an unknown shape');
  const values = [...update.values, payload];
  const insert = realtimeInsert(`$${values.length}`, 'i.number', 'ch JOIN incidents i ON i.org_id = $1 AND i.id = ch.id');
  return { sql: `WITH ch AS (${update.sql}), rt AS (${insert}) SELECT ch.id FROM ch`, values };
}

/** changeWithEvent with the event the change itself says (changeEventType) about the row after it, or the plain UPDATE without a stamp. */
export function changeStatementWithEvent(
  orgId: string,
  change: Pick<IncidentChange, 'incidentId' | 'patch' | 'expect' | 'events' | 'incident'>,
  stamp: RealtimeStamp | null,
): Statement {
  const payload = stamp === null ? null : incidentPayload(orgId, changeEventType(change), change.incident, stamp);
  return changeWithEvent(orgId, change, payload);
}
