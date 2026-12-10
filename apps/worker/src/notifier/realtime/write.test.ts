import type { WsServerEvent } from '@dozor/contracts/ws';
import { describe, expect, it } from 'vitest';
import { fakeQuery, memoryLogger } from '../core/fakes.test-support.ts';
import { RealtimeEventError } from './event.ts';
import { MAX_REALTIME_PER_INSERT, writeRealtime, writeRealtimeHints } from './write.ts';

const ORG = '01890000-0000-7000-8000-000000000001';
const OTHER = '01890000-0000-7000-8000-000000000009';
const AT = '2026-12-09T12:00:00.000Z';
const agent = (n: number): string => `01890000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const offline = (n: number, org = ORG): WsServerEvent => ({ type: 'agent.status', org_id: org, env_id: null, at: AT, data: { agent_id: agent(n), status: 'offline' } });
// A broken event as a caller could build one (a typed value with a value the contract refuses).
const broken: WsServerEvent = { type: 'agent.status', org_id: ORG, env_id: null, at: 'never', data: { agent_id: agent(1), status: 'offline' } };

describe('writeRealtime', () => {
  it('writes one row per event of kind realtime with the payload {v:1, event}, in one statement', async () => {
    const { query, statements } = fakeQuery(() => 0);
    expect(await writeRealtime(query, ORG, [offline(1), offline(2)])).toBe(2);
    expect(statements).toHaveLength(1);
    expect(statements[0]?.sql).toBe("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'realtime', $2::jsonb), ($1, 'realtime', $3::jsonb)");
    expect(statements[0]?.values[0]).toBe(ORG);
    expect(statements[0]?.values.slice(1).map((v): unknown => JSON.parse(String(v)))).toEqual([
      { v: 1, event: offline(1) },
      { v: 1, event: offline(2) },
    ]);
  });

  it('takes a single event too', async () => {
    const { query, statements } = fakeQuery(() => 0);
    expect(await writeRealtime(query, ORG, offline(1))).toBe(1);
    expect(statements).toHaveLength(1);
  });

  it(`writes more than ${MAX_REALTIME_PER_INSERT} events in several statements`, async () => {
    const { query, statements } = fakeQuery(() => 0);
    const events = Array.from({ length: MAX_REALTIME_PER_INSERT + 1 }, (_, i) => offline(i + 1));
    expect(await writeRealtime(query, ORG, events)).toBe(MAX_REALTIME_PER_INSERT + 1);
    expect(statements.map((s) => s.values.length)).toEqual([MAX_REALTIME_PER_INSERT + 1, 2]);
  });

  it('nothing for no event', async () => {
    const { query, statements } = fakeQuery(() => 0);
    expect(await writeRealtime(query, ORG, [])).toBe(0);
    expect(statements).toEqual([]);
  });

  it('fails closed: one broken or foreign event throws before ANY statement, the valid ones are not written either', async () => {
    const { query, statements } = fakeQuery(() => 0);
    await expect(writeRealtime(query, ORG, [offline(1), broken])).rejects.toBeInstanceOf(RealtimeEventError);
    await expect(writeRealtime(query, ORG, [offline(1, OTHER)])).rejects.toMatchObject({ code: 'foreign_org' });
    expect(statements).toEqual([]);
  });

  it('a failing statement throws to the caller (its transaction is broken)', async () => {
    const failing = (): Promise<never> => Promise.reject(new Error('connection lost'));
    await expect(writeRealtime(failing, ORG, offline(1))).rejects.toThrow('connection lost');
  });
});

describe('writeRealtimeHints', () => {
  it('drops and logs a broken event (code and type, no value) and writes the valid ones', async () => {
    const { query, statements } = fakeQuery(() => 0);
    const logger = memoryLogger();
    expect(await writeRealtimeHints(query, ORG, [broken, offline(2)], logger)).toBe(1);
    expect(statements).toHaveLength(1);
    expect(JSON.parse(String(statements[0]?.values[1]))).toEqual({ v: 1, event: offline(2) });
    expect(logger.lines).toEqual([{ level: 'error', event: 'realtime.event_refused', fields: { code: 'invalid', type: 'agent.status' } }]);
  });

  it('writes nothing, and runs no statement, when every event is refused', async () => {
    const { query, statements } = fakeQuery(() => 0);
    const logger = memoryLogger();
    expect(await writeRealtimeHints(query, ORG, [offline(1, OTHER)], logger)).toBe(0);
    expect(statements).toEqual([]);
    expect(logger.lines[0]?.fields).toEqual({ code: 'foreign_org', type: 'agent.status' });
  });
});
