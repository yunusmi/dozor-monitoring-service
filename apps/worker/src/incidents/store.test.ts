// The events of the engine carry the engine clock (T-196, migration 0004-21): the statements of IncidentStore that write incident_events
// name `at` with the instant of each draft, and an instant that is not a valid time refuses before anything is written.
import type { AlertUpsert, Incident, IncidentEventDraft } from '@dozor/core/incidents';
import type { PolicySnapshot } from '@dozor/core/oncall';
import { describe, expect, it } from 'vitest';
import { engineEventsStatement, eventAt, IncidentStore, type NewIncident } from './store.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-0000000000f1';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
const SERVICE = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const CHECK = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const INCIDENT = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
const USER = '0190a1b2-c3d4-7e5f-8a9b-0000000000b1';
// A time of the engine with milliseconds, far from the clock of this test run.
const AT = Date.UTC(2026, 11, 23, 10, 0, 0, 7);
const MAX_DATE_MS = 8.64e15;

interface Call {
  readonly sql: string;
  readonly values: readonly unknown[];
}

function fake(answer: (sql: string) => Record<string, unknown>[] = () => []) {
  const calls: Call[] = [];
  const query = (sql: string, values: readonly unknown[] = []) => {
    calls.push({ sql, values });
    return Promise.resolve(answer(sql));
  };
  return { query, calls };
}

const ids = (): (() => string) => {
  let n = 0;
  return () => `0190a1b2-c3d4-7e5f-8a9b-${(++n).toString().padStart(12, '0')}`;
};

const draft = (at: number, over: Partial<IncidentEventDraft> = {}): IncidentEventDraft => ({ type: 'note', at, actorId: null, data: {}, ...over });
const times = (values: readonly unknown[]): unknown[] => values.map((v) => (v instanceof Date ? v.getTime() : v));

/** Not a valid instant: not finite, outside the range of a JavaScript date, or not a number at all (a broken caller). */
const BROKEN: readonly unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, MAX_DATE_MS + 1, -MAX_DATE_MS - 1, undefined, null, '2026-12-23T10:00:00.007Z', new Date(AT)];
/** A draft whose `at` is not a number, as a caller outside the types could hand it. */
function brokenDraft(at: unknown): IncidentEventDraft {
  const broken = { ...draft(0) };
  Reflect.set(broken, 'at', at);
  return broken;
}

describe('eventAt: the instant of a draft as the engine decided it', () => {
  it('is the instant of the draft, to the millisecond, also at the bounds of a date', () => {
    expect(eventAt(draft(AT)).getTime()).toBe(AT);
    expect(eventAt(draft(0)).getTime()).toBe(0);
    expect(eventAt(draft(MAX_DATE_MS)).getTime()).toBe(MAX_DATE_MS);
    expect(eventAt(draft(-MAX_DATE_MS)).getTime()).toBe(-MAX_DATE_MS);
  });

  it.each(BROKEN.map((at) => [String(at), at]))('refuses %s: never the time of the database instead', (_name, at) => {
    expect(() => eventAt(brokenDraft(at))).toThrow(RangeError);
  });
});

describe('appendEvents: one INSERT with the instants of the drafts', () => {
  it('names at, in the order of the drafts, with their own ids and the company and incident once', async () => {
    const db = fake();
    const store = new IncidentStore(db.query, ORG, ids());
    const written = await store.appendEvents(INCIDENT, [
      draft(AT, { type: 'resolved', data: { reason: 'recovered' } }),
      draft(AT + 1, { type: 'notified', actorId: USER, data: { reason: 'recovery' } }),
    ]);
    expect(written).toEqual(['0190a1b2-c3d4-7e5f-8a9b-000000000001', '0190a1b2-c3d4-7e5f-8a9b-000000000002']);
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0]?.sql).toBe(
      'INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data, at) VALUES ' +
        '($1, $3, $2, $4, $5, $6::jsonb, $7::timestamptz), ($1, $8, $2, $9, $10, $11::jsonb, $12::timestamptz)',
    );
    expect(times(db.calls[0]?.values ?? [])).toEqual([
      ORG,
      INCIDENT,
      written[0],
      'resolved',
      null,
      '{"reason":"recovered"}',
      AT,
      written[1],
      'notified',
      USER,
      '{"reason":"recovery"}',
      AT + 1,
    ]);
    expect(db.calls[0]?.values[6]).toBeInstanceOf(Date);
  });

  it('no drafts: no statement and no id', async () => {
    const db = fake();
    let taken = 0;
    expect(await new IncidentStore(db.query, ORG, () => String(++taken)).appendEvents(INCIDENT, [])).toEqual([]);
    expect(db.calls).toEqual([]);
    expect(taken).toBe(0);
    expect(engineEventsStatement(ORG, INCIDENT, [], () => 'x')).toBeNull();
  });

  it.each(BROKEN.map((at) => [String(at), at]))('a draft at %s refuses the whole statement: nothing is queried, no id is taken', async (_name, at) => {
    const db = fake();
    let taken = 0;
    const store = new IncidentStore(db.query, ORG, () => String(++taken));
    // the broken draft comes second: a valid first one must not be written or take an id either
    await expect(store.appendEvents(INCIDENT, [draft(AT), brokenDraft(at)])).rejects.toThrow(RangeError);
    expect(db.calls).toEqual([]);
    expect(taken).toBe(0);
  });
});

describe('openIncident: the events of the opening at the engine clock', () => {
  const incident: Incident = {
    id: INCIDENT,
    kind: 'check',
    envId: ENV,
    rootCheckId: CHECK,
    rootServiceId: SERVICE,
    agentId: null,
    severity: 'critical',
    status: 'triggered',
    startedAt: AT,
    ackedAt: null,
    ackedBy: null,
    resolvedAt: null,
    escalated: false,
    escalationLevel: 0,
    planBase: AT,
    lastNotifiedAt: AT,
    lastStepAt: AT,
    lastAlertAt: AT,
    escalateAt: null,
    escalationWaits: null,
    maintenance: false,
    groupedInto: null,
    openedRoundAt: AT - 30_000,
    closedRoundAt: null,
  };
  const snapshot: PolicySnapshot = { policyId: USER, version: 1, repeatTimes: 1, repeatPauseMin: 15, levels: [] };
  const opening: NewIncident = { incident, title: 'api · http', policy: { policyId: null, snapshot, gap: { kind: 'none' }, problem: null } };
  const alert: AlertUpsert = { incidentId: INCIDENT, checkId: CHECK, at: AT, isNew: true, expectWake: null, wake: 'none' };
  const fed = { checkId: CHECK, envId: ENV };

  it('the ev part names at and takes the instant of each draft', async () => {
    // The statement answers the new incident (in another environment, so it is not read back as fed).
    const db = fake(() => [{ part: 'i', number: 7, env_id: '0190a1b2-c3d4-7e5f-8a9b-0000000000e2' }]);
    const store = new IncidentStore(db.query, ORG, ids());
    const opened = await store.openIncident(opening, [draft(AT, { type: 'opened' }), draft(AT, { type: 'notified', data: { reason: 'opened' } })], alert, [], fed, true);
    expect(opened).toEqual({ opened: true, number: 7, fed: [] });
    expect(db.calls).toHaveLength(1);
    const { sql, values } = db.calls[0] ?? { sql: '', values: [] };
    expect(sql).toContain('ev AS (INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data, at)');
    expect(sql).toContain('SELECT $1, v.column1, inc.id, v.column2, v.column3, v.column4, v.column5 FROM inc, (VALUES ');
    const tuples = [...sql.matchAll(/\(\$(\d+)::uuid, \$(\d+)::text, \$(\d+)::uuid, \$(\d+)::jsonb, \$(\d+)::timestamptz\)/g)];
    expect(tuples).toHaveLength(2);
    expect(tuples.map((m) => [values[Number(m[2]) - 1], times([values[Number(m[5]) - 1]])[0]])).toEqual([
      ['opened', AT],
      ['notified', AT],
    ]);
  });

  it.each(BROKEN.map((at) => [String(at), at]))('a draft at %s: nothing is queried, not even the company lock', async (_name, at) => {
    const db = fake();
    let taken = 0;
    const store = new IncidentStore(db.query, ORG, () => String(++taken));
    await expect(store.openIncident(opening, [draft(AT, { type: 'opened' }), brokenDraft(at)], alert, [], fed)).rejects.toThrow(RangeError);
    expect(db.calls).toEqual([]);
    expect(taken).toBe(0);
  });
});
