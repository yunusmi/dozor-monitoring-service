import type { NewResult } from '@dozor/database/models/ops';
import { describe, expect, it } from 'vitest';
import { fakeQuery, memoryLogger } from '../notifier/core/fakes.test-support.ts';
import { checkResultEvent, incidentsChanged, SERVICE_STATE_SQL, serviceStateOf, writeResultEvents } from './realtime.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const CHECK = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const SERVICE = '0190a1b2-c3d4-7e5f-8a9b-000000000004';
const TIME = Date.UTC(2026, 11, 9, 12, 0, 0, 123);
const DECIDED = TIME + 2_000;

const result = (over: Partial<NewResult> = {}): NewResult => ({
  time: new Date(TIME),
  checkId: CHECK,
  envId: ENV,
  location: 'fra',
  roundAt: new Date(TIME - 123),
  outcome: 'ok',
  latencyMs: 42,
  status: 200,
  error: null,
  payload: { big: 'x'.repeat(1000) },
  ...over,
});

const payloads = (values: readonly unknown[]): unknown[] => values.slice(1).map((v): unknown => JSON.parse(String(v)));

describe('checkResultEvent', () => {
  it('carries the ids, the stored time, the location and ok/latency/status; no payload, no error text', () => {
    expect(checkResultEvent(ORG, result())).toEqual({
      type: 'check.result',
      org_id: ORG,
      env_id: ENV,
      at: new Date(TIME).toISOString(),
      data: { check_id: CHECK, location: 'fra', ok: true, latency_ms: 42, status: 200 },
    });
    expect(checkResultEvent(ORG, result({ outcome: 'fail', latencyMs: null, status: null, error: 'refused' })).data).toEqual({
      check_id: CHECK,
      location: 'fra',
      ok: false,
      latency_ms: null,
      status: null,
    });
    expect(checkResultEvent(ORG, result({ outcome: 'no_data' })).data).toMatchObject({ ok: false });
  });
});

describe('serviceStateOf', () => {
  it('the worst open incident, else ok with recent data, else no_data (the API rule)', () => {
    expect(serviceStateOf({ worst: 2, recent: true })).toBe('critical');
    expect(serviceStateOf({ worst: '1', recent: false })).toBe('warning');
    expect(serviceStateOf({ worst: null, recent: true })).toBe('ok');
    expect(serviceStateOf({ worst: null, recent: false })).toBe('no_data');
  });

  it('throws on an answer it cannot read (never a guessed state)', () => {
    expect(() => serviceStateOf(undefined)).toThrow(RangeError);
    expect(() => serviceStateOf({ worst: 3, recent: true })).toThrow(RangeError);
    expect(() => serviceStateOf({ worst: null, recent: 'yes' })).toThrow(RangeError);
    expect(() => serviceStateOf({ worst: Number.NaN, recent: true })).toThrow(RangeError);
  });
});

describe('incidentsChanged', () => {
  it('true only when the engine opened, changed or closed an incident', () => {
    const none = { decided: 1, opened: 0, changed: 0, closed: 0, messages: 0 };
    expect(incidentsChanged(undefined)).toBe(false);
    expect(incidentsChanged(none)).toBe(false);
    expect(incidentsChanged({ ...none, opened: 1 })).toBe(true);
    expect(incidentsChanged({ ...none, changed: 1 })).toBe(true);
    expect(incidentsChanged({ ...none, closed: 1 })).toBe(true);
  });
});

describe('writeResultEvents', () => {
  it('without an incident change: one statement, the check.result row only', async () => {
    const { query, statements } = fakeQuery(() => 0);
    const n = await writeResultEvents(query, memoryLogger(), { orgId: ORG, row: result(), serviceId: SERVICE, incidentsChanged: false, decidedAt: DECIDED });
    expect(n).toBe(1);
    expect(statements).toHaveLength(1);
    expect(statements[0]?.sql).toMatch(/^INSERT INTO outbox \(org_id, kind, payload\) VALUES \(\$1, 'realtime', \$2::jsonb\)$/);
    const [row] = payloads(statements[0]?.values ?? []);
    expect(row).toEqual({ v: 1, event: checkResultEvent(ORG, result()) });
    // the row stays small: no payload or error of the result
    expect(String(statements[0]?.values[1]).length).toBeLessThan(400);
  });

  it('after an incident change: reads the state in the environment, then writes check.result and service.state in one statement', async () => {
    const { query, statements } = fakeQuery(() => 0, (sql) => (sql === SERVICE_STATE_SQL ? [{ worst: 2, recent: true }] : undefined));
    const n = await writeResultEvents(query, memoryLogger(), { orgId: ORG, row: result({ outcome: 'fail' }), serviceId: SERVICE, incidentsChanged: true, decidedAt: DECIDED });
    expect(n).toBe(2);
    expect(statements.map((s) => s.sql === SERVICE_STATE_SQL)).toEqual([true, false]);
    expect(statements[0]?.values).toEqual([ORG, ENV, SERVICE, true]);
    expect(payloads(statements[1]?.values ?? [])[1]).toEqual({
      v: 1,
      event: { type: 'service.state', org_id: ORG, env_id: ENV, at: new Date(DECIDED).toISOString(), data: { service_id: SERVICE, state: 'critical' } },
    });
  });

  it('a no_data result asks the database for recent data (it does not count itself)', async () => {
    const { query, statements } = fakeQuery(() => 0, (sql) => (sql === SERVICE_STATE_SQL ? [{ worst: null, recent: false }] : undefined));
    await writeResultEvents(query, memoryLogger(), { orgId: ORG, row: result({ outcome: 'no_data' }), serviceId: SERVICE, incidentsChanged: true, decidedAt: DECIDED });
    expect(statements[0]?.values[3]).toBe(false);
    expect(payloads(statements[1]?.values ?? [])[1]).toMatchObject({ event: { data: { state: 'no_data' } } });
  });

  it('no service known: no state is read', async () => {
    const { query, statements } = fakeQuery(() => 0);
    expect(await writeResultEvents(query, memoryLogger(), { orgId: ORG, row: result(), serviceId: null, incidentsChanged: true, decidedAt: DECIDED })).toBe(1);
    expect(statements).toHaveLength(1);
  });

  it('an unreadable state costs the service.state hint only, logged; the check.result row is still written', async () => {
    const { query, statements } = fakeQuery(() => 0, (sql) => (sql === SERVICE_STATE_SQL ? [{ worst: 'x', recent: true }] : undefined));
    const logger = memoryLogger();
    expect(await writeResultEvents(query, logger, { orgId: ORG, row: result(), serviceId: SERVICE, incidentsChanged: true, decidedAt: DECIDED })).toBe(1);
    expect(logger.events()).toEqual(['realtime.service_state_unreadable']);
    expect(statements).toHaveLength(2);
  });

  it('an event the contract refuses (a broken time) is logged and not written; the stored result is not failed', async () => {
    const { query, statements } = fakeQuery(() => 0);
    const logger = memoryLogger();
    const n = await writeResultEvents(query, logger, { orgId: ORG, row: result({ time: new Date(Number.NaN) }), serviceId: SERVICE, incidentsChanged: false, decidedAt: DECIDED });
    expect(n).toBe(0);
    expect(statements).toEqual([]);
    expect(logger.lines[0]).toMatchObject({ event: 'realtime.event_refused', fields: { code: 'invalid', type: 'check.result' } });
  });

  it('a location longer than the contract allows is refused the same way', async () => {
    const { query, statements } = fakeQuery(() => 0);
    const logger = memoryLogger();
    expect(await writeResultEvents(query, logger, { orgId: ORG, row: result({ location: 'x'.repeat(65) }), serviceId: SERVICE, incidentsChanged: false, decidedAt: DECIDED })).toBe(0);
    expect(statements).toEqual([]);
  });
});
