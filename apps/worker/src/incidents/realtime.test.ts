import type { Incident, IncidentChange } from '@dozor/core/incidents';
import { WsServerEvent } from '@dozor/contracts/ws';
import { describe, expect, it } from 'vitest';
import type { Logger } from '../logger.ts';
import { MAX_REALTIME_BYTES, readRealtimePayload } from '../notifier/realtime/event.ts';
import {
  changeEventType,
  changeStatementWithEvent,
  changeWithEvent,
  incidentPayload,
  logRefusal,
  NUMBER_PLACEHOLDER,
  realtimeAt,
  realtimeInsert,
  timelineWithEvent,
} from './realtime.ts';
import { ORPHANS_SQL } from '../jobs/janitor/statements.ts';
import { closeOrphans } from '../jobs/janitor/tasks.ts';
import { changeStatement } from './rows.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-0000000000f1';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
const INCIDENT = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
const AT = Date.UTC(2026, 11, 21, 10, 0, 0);

interface Logged {
  readonly event: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

function recording(): { logger: Logger; lines: Logged[] } {
  const lines: Logged[] = [];
  const push = (event: string, fields: Readonly<Record<string, unknown>> = {}): void => {
    lines.push({ event, fields });
  };
  return { lines, logger: { info: push, warn: push, error: (event, _error, fields) => push(event, fields) } };
}

const incident = (over: Partial<Incident> = {}): Pick<Incident, 'id' | 'envId' | 'status' | 'severity'> => ({
  id: INCIDENT,
  envId: ENV,
  status: 'triggered',
  severity: 'critical',
  ...over,
});

type Change = Pick<IncidentChange, 'incidentId' | 'patch' | 'expect' | 'events' | 'incident'>;
const row = (status: Incident['status']): Incident => ({
  id: INCIDENT,
  kind: 'check',
  envId: ENV,
  rootCheckId: null,
  rootServiceId: null,
  agentId: null,
  severity: 'critical',
  status,
  startedAt: AT - 60_000,
  ackedAt: null,
  ackedBy: null,
  resolvedAt: status === 'resolved' ? AT : null,
  escalated: false,
  escalationLevel: 0,
  planBase: 0,
  lastNotifiedAt: null,
  lastStepAt: null,
  lastAlertAt: null,
  escalateAt: null,
  escalationWaits: null,
  maintenance: false,
  groupedInto: null,
  openedRoundAt: null,
  closedRoundAt: null,
});
const change = (patch: IncidentChange['patch'], events: IncidentChange['events'] = [], status: Incident['status'] = 'triggered'): Change => ({
  incidentId: INCIDENT,
  patch,
  expect: { status: 'triggered' },
  events,
  incident: row(status),
});

describe('changeEventType: one realtime type per change of an incident row', () => {
  it('resolved, acked, escalated, else updated; the status of the patch wins over the events', () => {
    expect(changeEventType({ patch: { status: 'resolved', resolvedAt: AT }, events: [{ type: 'resolved', at: AT, actorId: null, data: {} }] })).toBe('incident.resolved');
    // a closing that also sends a step in the same change is still a closing
    expect(changeEventType({ patch: { status: 'resolved' }, events: [{ type: 'escalated', at: AT, actorId: null, data: {} }] })).toBe('incident.resolved');
    expect(changeEventType({ patch: { status: 'acknowledged' }, events: [] })).toBe('incident.acked');
    expect(changeEventType({ patch: { escalationLevel: 1 }, events: [{ type: 'escalated', at: AT, actorId: null, data: { index: 1 } }] })).toBe('incident.escalated');
    for (const patch of [{ severity: 'critical' as const }, { maintenance: false }, { groupedInto: INCIDENT }, { escalateAt: AT }, { lastNotifiedAt: AT }, {}]) {
      expect(changeEventType({ patch, events: [{ type: 'notified', at: AT, actorId: null, data: { reason: 'repeat' } }] })).toBe('incident.updated');
    }
    // a status written back unchanged is not a transition
    expect(changeEventType({ patch: { status: 'triggered' }, events: [] })).toBe('incident.updated');
  });
});

describe('realtimeAt', () => {
  it('an ISO instant, and a text the contract refuses for anything that is not one', () => {
    expect(realtimeAt(AT)).toBe('2026-12-21T10:00:00.000Z');
    expect(realtimeAt(0)).toBe('1970-01-01T00:00:00.000Z');
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 8.64e15 + 1]) expect(realtimeAt(bad)).toBe('invalid');
    expect(realtimeAt(8.64e15)).toBe(new Date(8.64e15).toISOString());
  });
});

describe('incidentPayload', () => {
  it('the API.md event shape: envelope of the company and the environment of the incident, data id, number, status, severity', () => {
    const { logger, lines } = recording();
    const json = incidentPayload(ORG, 'incident.opened', incident(), { at: AT, logger });
    expect(JSON.parse(String(json))).toEqual({
      v: 1,
      event: {
        type: 'incident.opened',
        org_id: ORG,
        env_id: ENV,
        at: '2026-12-21T10:00:00.000Z',
        data: { incident_id: INCIDENT, number: NUMBER_PLACEHOLDER, status: 'triggered', severity: 'critical' },
      },
    });
    expect(lines).toEqual([]);
    // what the relay reads back and the API relay accepts, also with the number the statement puts in
    const stored = JSON.parse(String(json)) as { v: 1; event: { data: { number: number } } };
    stored.event.data.number = 147;
    const read = readRealtimePayload(ORG, stored);
    expect(read).toMatchObject({ ok: true, event: { data: { number: 147 } } });
    if (read.ok) expect(WsServerEvent.safeParse(read.event).success).toBe(true);
  });

  it('lower-cases the ids, as the API compares them', () => {
    const json = incidentPayload(ORG.toUpperCase(), 'incident.updated', incident({ id: INCIDENT.toUpperCase(), envId: ENV.toUpperCase() }), { at: AT, logger: recording().logger });
    expect(JSON.parse(String(json))).toMatchObject({ event: { org_id: ORG, env_id: ENV, data: { incident_id: INCIDENT } } });
  });

  it('the placeholder is the largest number, so the size bound holds for every stored one', () => {
    expect(NUMBER_PLACEHOLDER).toBe(Number.MAX_SAFE_INTEGER);
    const json = String(incidentPayload(ORG, 'incident.resolved', incident(), { at: AT, logger: recording().logger }));
    expect(Buffer.byteLength(json)).toBeLessThan(MAX_REALTIME_BYTES);
  });

  it('fails closed: a broken id, environment, status, severity or instant is logged by code and type (never a value) and gives null', () => {
    const cases: [Partial<Incident>, number][] = [
      [{ id: 'not-an-id' }, AT],
      [{ envId: 'nowhere' }, AT],
      [{ envId: '' }, AT],
      [{ status: 'open' as Incident['status'] }, AT],
      [{ severity: 'major' as Incident['severity'] }, AT],
      [{}, Number.NaN],
    ];
    for (const [over, at] of cases) {
      const { logger, lines } = recording();
      expect(incidentPayload(ORG, 'incident.updated', incident(over), { at, logger })).toBeNull();
      expect(lines).toEqual([{ event: 'realtime.event_refused', fields: { code: 'invalid', type: 'incident.updated' } }]);
      expect(JSON.stringify(lines)).not.toMatch(/not-an-id|nowhere|open|major/);
    }
  });
});

describe('changeWithEvent: the UPDATE of a change and its realtime row in ONE statement', () => {
  const payload = String(incidentPayload(ORG, 'incident.resolved', incident({ status: 'resolved' }), { at: AT, logger: recording().logger }));

  it('wraps the shared conditional UPDATE: same values, the payload last, the row only from a matched UPDATE, with its number', () => {
    const c = change({ status: 'resolved', resolvedAt: AT }, [], 'resolved');
    const plain = changeStatement(ORG, c);
    const wrapped = changeWithEvent(ORG, c, payload);
    expect(wrapped.values).toEqual([...plain.values, payload]);
    const n = wrapped.values.length;
    expect(wrapped.sql).toBe(
      `WITH ch AS (${plain.sql}), rt AS (INSERT INTO outbox (org_id, kind, payload)
            SELECT $1, 'realtime', jsonb_set($${n}::jsonb, '{event,data,number}', to_jsonb(i.number)) FROM ch JOIN incidents i ON i.org_id = $1 AND i.id = ch.id) SELECT ch.id FROM ch`,
    );
    // the plain statement without a payload
    expect(changeWithEvent(ORG, c, null)).toEqual(plain);
  });

  it('changeStatementWithEvent: the type and the row of the change itself; no stamp, no event; a refused event, the plain UPDATE', () => {
    const { logger, lines } = recording();
    const c = change({ status: 'resolved', resolvedAt: AT }, [{ type: 'resolved', at: AT, actorId: null, data: {} }], 'resolved');
    const withEvent = changeStatementWithEvent(ORG, c, { at: AT, logger });
    expect(JSON.parse(String(withEvent.values.at(-1)))).toMatchObject({ event: { type: 'incident.resolved', data: { status: 'resolved' } } });
    expect(changeStatementWithEvent(ORG, c, null)).toEqual(changeStatement(ORG, c));
    const broken = { ...c, incident: { ...c.incident, envId: 'nowhere' } };
    expect(changeStatementWithEvent(ORG, broken, { at: AT, logger })).toEqual(changeStatement(ORG, broken));
    expect(lines.map((l) => l.event)).toEqual(['realtime.event_refused']);
  });

  it('realtimeInsert names the payload, the number and the rows it selects from', () => {
    expect(realtimeInsert('$9', 'inc.number', 'inc')).toBe(`INSERT INTO outbox (org_id, kind, payload)
            SELECT $1, 'realtime', jsonb_set($9::jsonb, '{event,data,number}', to_jsonb(inc.number)) FROM inc`);
  });
});

describe('timelineWithEvent: a timeline entry and its incident.event in ONE statement', () => {
  const EVENT = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
  const insert = {
    sql: `INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ($1, $2, $3, 'note', NULL, $4::jsonb)`,
    values: [ORG, EVENT, INCIDENT, '{}'],
  };
  const entry = { insert, incidentId: INCIDENT, eventId: EVENT, eventType: 'note' };

  it('the entry RETURNING its incident and instant, the row from it with the env and instant of the database, the payload last', () => {
    const refused: string[] = [];
    const s = timelineWithEvent(ORG, entry, (error) => refused.push(error.code));
    expect(refused).toEqual([]);
    expect(s.values.slice(0, 4)).toEqual(insert.values);
    expect(s.sql).toContain(`WITH ev AS (${insert.sql} RETURNING incident_id, at)`);
    expect(s.sql).toContain("jsonb_set(jsonb_set($5::jsonb, '{event,env_id}', to_jsonb(i.env_id)), '{event,at}', to_jsonb(to_char(ev.at AT TIME ZONE 'UTC'");
    expect(s.sql).toContain('FROM ev JOIN incidents i ON i.org_id = $1 AND i.id = ev.incident_id');
    const stored: unknown = JSON.parse(String(s.values[4]));
    expect(readRealtimePayload(ORG, stored)).toEqual({
      ok: true,
      event: {
        type: 'incident.event',
        org_id: ORG,
        env_id: '00000000-0000-4000-8000-000000000000',
        at: '2000-01-01T00:00:00.000Z',
        data: { incident_id: INCIDENT, event_id: EVENT, event_type: 'note' },
      },
    });
  });

  it('a refused event goes to onRefused by code and the entry is written alone; logRefusal logs code and type, never a value', () => {
    const r = recording();
    const s = timelineWithEvent(ORG, { ...entry, eventType: 'x'.repeat(40) }, logRefusal(r.logger, 'incident.event'));
    expect(s).toBe(insert);
    expect(r.lines).toEqual([{ event: 'realtime.event_refused', fields: { code: 'invalid', type: 'incident.event' } }]);
    expect(JSON.stringify(r.lines)).not.toContain('xxxx');
  });

  it('another statement shape is a defect, never an entry without its event', () => {
    const none = () => undefined;
    expect(() => timelineWithEvent(ORG, { ...entry, insert: { ...insert, sql: `${insert.sql} RETURNING id` } }, none)).toThrow(/unknown shape/);
    expect(() => timelineWithEvent(ORG, { ...entry, insert: { ...insert, sql: 'INSERT INTO outbox (org_id) VALUES ($1)' } }, none)).toThrow(/unknown shape/);
  });
});

describe('the janitor closings with and without the realtime logger', () => {
  const DAY = 86_400_000;
  const orphanRow = {
    id: INCIDENT,
    kind: 'check',
    env_id: ENV,
    root_check_id: '0190a1b2-c3d4-7e5f-8a9b-0000000000c9',
    root_service_id: '0190a1b2-c3d4-7e5f-8a9b-0000000000a9',
    agent_id: null,
    severity: 'warning',
    status: 'triggered',
    started_at: new Date(AT - 10 * DAY),
    acked_at: null,
    acked_by: null,
    resolved_at: null,
    escalated: false,
    escalation_level: 0,
    escalation_plan_base: 0,
    last_notified_at: new Date(AT - 10 * DAY),
    last_step_at: new Date(AT - 10 * DAY),
    last_alert_at: new Date(AT - 10 * DAY),
    escalate_at: null,
    escalation_waits: null,
    maintenance: false,
    grouped_into: null,
    opened_round_at: new Date(AT - 10 * DAY),
    closed_round_at: null,
    orphaned_since: new Date(AT - 8 * DAY),
    last_round_at: null,
  };
  const fake = () => {
    const calls: { sql: string; values: readonly unknown[] }[] = [];
    const query = (sql: string, values: readonly unknown[] = []) => {
      calls.push({ sql, values });
      if (sql === ORPHANS_SQL) return Promise.resolve([orphanRow]);
      // T-329: the audit row of the closing (one per closed incident)
      if (/^INSERT INTO audit_log/.test(sql)) return Promise.resolve([{ id: '0190a1b2-c3d4-7e5f-8a9b-000000000a01' }]);
      return Promise.resolve(/UPDATE incidents/.test(sql) ? [{ id: INCIDENT }] : []);
    };
    return { query, calls };
  };
  const input = { at: AT, orphanDays: 7, ackOnResolve: 'leave_null' as const, limit: 10, newId: () => '0190a1b2-c3d4-7e5f-8a9b-000000000e01', realtime: null };

  it('with it: incident.resolved at the janitor clock in the UPDATE of the closing, no statement more; without it: the plain UPDATE', async () => {
    const on = fake();
    expect(await closeOrphans(on.query, ORG, { ...input, realtime: recording().logger })).toEqual({ closed: 1, corruptIds: [], read: 1 });
    const update = on.calls[1];
    expect(update?.sql).toMatch(/^WITH ch AS \(UPDATE incidents SET status = /);
    expect(JSON.parse(String(update?.values.at(-1)))).toEqual({
      v: 1,
      event: {
        type: 'incident.resolved',
        org_id: ORG,
        env_id: ENV,
        at: realtimeAt(AT),
        data: { incident_id: INCIDENT, number: NUMBER_PLACEHOLDER, status: 'resolved', severity: 'warning' },
      },
    });
    // the three statements of the closing, then the company lock and the audit row (T-329): no statement more for the realtime event
    expect(on.calls).toHaveLength(5);
    const off = fake();
    await closeOrphans(off.query, ORG, input);
    expect(off.calls[1]?.sql).toMatch(/^UPDATE incidents /);
    expect(off.calls.some((c) => /outbox/.test(c.sql))).toBe(false);
  });
});
