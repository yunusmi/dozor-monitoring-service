// The realtime events of incident changes made by the worker (T-378): the engine (openings, closings, updates, groupings, lifts,
// repeats), the escalation timer (steps, rearms, stops, a note to the admins), the janitor (orphan and age closings), the agent sweep
// (offline openings), the timeline entries of the mail note and the automatic status page update (timelineWithEvent) and, through the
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
  return checked(orgId, event, logRefusal(stamp.logger, type));
}

/** What a writer does with an event the contract refused (the change goes on without it). */
export type OnRefused = (error: RealtimeEventError) => void;

/** Logs a refused event of `type` (`realtime.event_refused {code, type}`, issue paths, never a value). */
export function logRefusal(logger: Logger, type: string): OnRefused {
  return (error) => logger.error('realtime.event_refused', error, { code: error.code, type });
}

function checked(orgId: string, event: unknown, onRefused: OnRefused): string | null {
  try {
    return JSON.stringify(realtimePayload(orgId, event));
  } catch (error) {
    if (!(error instanceof RealtimeEventError)) throw error;
    onRefused(error);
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

/** The env and instant a timeline payload is checked with before the statement puts the stored ones in (fixed lengths: the size holds). */
const TIMELINE_ENV_PLACEHOLDER = '00000000-0000-4000-8000-000000000000';
const TIMELINE_AT_PLACEHOLDER = '2000-01-01T00:00:00.000Z';
const TIMELINE_HEAD = 'INSERT INTO incident_events ';

/** One timeline entry the worker writes outside the engine (the note of an unknown mail delivery, the automatic status page update). */
export interface TimelineEntry {
  /** The INSERT of the one incident_events row, without RETURNING. */
  readonly insert: Statement;
  readonly incidentId: string;
  readonly eventId: string;
  /** incident_events.type, the event_type of the panel. */
  readonly eventType: string;
}

/**
 * The INSERT of one timeline entry with its `incident.event` realtime row in the same statement: the row exists if and only if the
 * entry does, with the env of the incident and the instant the entry got (its `at`, the database clock), both put in by the statement.
 * The payload is checked with placeholders first; a refused one goes to `onRefused` (logRefusal, or a problem code of the caller) and
 * the entry is written without it. The statement returns no rows the caller reads.
 */
export function timelineWithEvent(orgId: string, entry: TimelineEntry, onRefused: OnRefused): Statement {
  // The shape this wraps; another one is a defect of the caller, never a silent entry without its event.
  if (!entry.insert.sql.startsWith(TIMELINE_HEAD) || /\bRETURNING\b/i.test(entry.insert.sql)) throw new Error('the timeline statement has an unknown shape');
  const event = {
    type: 'incident.event',
    org_id: orgId,
    env_id: TIMELINE_ENV_PLACEHOLDER,
    at: TIMELINE_AT_PLACEHOLDER,
    data: { incident_id: entry.incidentId, event_id: entry.eventId, event_type: entry.eventType },
  };
  const payload = checked(orgId, event, onRefused);
  if (payload === null) return entry.insert;
  const values = [...entry.insert.values, payload];
  const at = `to_jsonb(to_char(ev.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))`;
  const stamped = `jsonb_set(jsonb_set($${values.length}::jsonb, '{event,env_id}', to_jsonb(i.env_id)), '{event,at}', ${at})`;
  return {
    sql: `WITH ev AS (${entry.insert.sql} RETURNING incident_id, at),
         rt AS (INSERT INTO outbox (org_id, kind, payload)
                SELECT $1, '${REALTIME_KIND}', ${stamped} FROM ev JOIN incidents i ON i.org_id = $1 AND i.id = ev.incident_id)
         SELECT 1 AS written FROM ev`,
    values,
  };
}
