import { describe, expect, it } from 'vitest';
import { MAX_REALTIME_BYTES, readRealtimePayload, RealtimeEventError, realtimeEvent, realtimePayload, relayBody, relayRoutingKey } from './event.ts';

const ORG = '01890000-0000-7000-8000-000000000001';
const OTHER = '01890000-0000-7000-8000-000000000009';
const ENV = '01890000-0000-7000-8000-000000000002';
const AGENT = '01890000-0000-7000-8000-0000000000ab';
const AT = '2026-12-09T12:00:00.000Z';

const agentStatus = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'agent.status',
  org_id: ORG,
  env_id: null,
  at: AT,
  data: { agent_id: AGENT, status: 'offline' },
  ...over,
});

function refused(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof RealtimeEventError) return error.code;
    throw error;
  }
  return 'accepted';
}

describe('realtimeEvent', () => {
  it('accepts an event of the contract and lower-cases every id, in the envelope and in data', () => {
    const event = realtimeEvent(ORG.toUpperCase(), agentStatus({ org_id: ORG.toUpperCase(), data: { agent_id: AGENT.toUpperCase(), status: 'offline' } }));
    expect(event).toEqual({ type: 'agent.status', org_id: ORG, env_id: null, at: AT, data: { agent_id: AGENT, status: 'offline' } });
    const result = realtimeEvent(ORG, {
      type: 'check.result',
      org_id: ORG,
      env_id: ENV.toUpperCase(),
      at: AT,
      data: { check_id: AGENT.toUpperCase(), location: 'FRA', ok: true, latency_ms: 12, status: 200 },
    });
    // ids only: the location is no id and keeps its case
    expect(result).toMatchObject({ env_id: ENV, data: { check_id: AGENT, location: 'FRA' } });
  });

  it('refuses what the contract refuses (fail closed), naming paths and never values', () => {
    expect(refused(() => realtimeEvent(ORG, agentStatus({ type: 'agent.gone' })))).toBe('invalid');
    expect(refused(() => realtimeEvent(ORG, agentStatus({ at: 'yesterday' })))).toBe('invalid');
    expect(refused(() => realtimeEvent(ORG, agentStatus({ data: { agent_id: 'not-a-uuid', status: 'offline' } })))).toBe('invalid');
    expect(refused(() => realtimeEvent(ORG, agentStatus({ data: { agent_id: AGENT, status: 'sleeping' } })))).toBe('invalid');
    expect(refused(() => realtimeEvent(ORG, null))).toBe('invalid');
    expect(refused(() => realtimeEvent(ORG, 'agent.status'))).toBe('invalid');
    try {
      realtimeEvent(ORG, agentStatus({ data: { agent_id: 'secret-value', status: 'offline' } }));
    } catch (error) {
      expect(String(error)).not.toContain('secret-value');
      expect(String(error)).toContain('data.agent_id');
    }
  });

  it('refuses a field the contract does not know, at any depth (the API relay would drop it as unknown_field)', () => {
    expect(refused(() => realtimeEvent(ORG, agentStatus({ extra: 1 })))).toBe('unknown_field');
    expect(refused(() => realtimeEvent(ORG, agentStatus({ data: { agent_id: AGENT, status: 'offline', name: 'x' } })))).toBe('unknown_field');
  });

  it('refuses an event of another company than the one it is written for', () => {
    expect(refused(() => realtimeEvent(OTHER, agentStatus()))).toBe('foreign_org');
  });

  it('every event the contract allows fits a relay message', () => {
    const longest = realtimeEvent(ORG, {
      type: 'check.result',
      org_id: ORG,
      env_id: ENV,
      at: '2026-12-09T12:00:00.000+05:30',
      data: { check_id: AGENT, kind: 'http', location: 'x'.repeat(64), ok: false, latency_ms: 2_147_483_647, status: -2_147_483_648 },
    });
    expect(Buffer.byteLength(relayBody(longest))).toBeLessThan(MAX_REALTIME_BYTES);
  });
});

describe('readRealtimePayload', () => {
  const payload = realtimePayload(ORG, agentStatus());

  it('reads what realtimePayload wrote', () => {
    expect(payload).toEqual({ v: 1, event: agentStatus() });
    expect(readRealtimePayload(ORG, JSON.parse(JSON.stringify(payload)))).toEqual({ ok: true, event: agentStatus() });
  });

  it('tolerates a top-level env_id only when it says what the event says', () => {
    expect(readRealtimePayload(ORG, { ...payload, env_id: null }).ok).toBe(true);
    expect(readRealtimePayload(ORG, { ...payload, env_id: ENV })).toEqual({ ok: false, code: 'invalid' });
  });

  it('refuses another version, a missing event, unknown keys, and an event of another company than the row', () => {
    expect(readRealtimePayload(ORG, { ...payload, v: 2 })).toEqual({ ok: false, code: 'invalid' });
    expect(readRealtimePayload(ORG, { v: 1 })).toEqual({ ok: false, code: 'invalid' });
    expect(readRealtimePayload(ORG, { ...payload, source: 'incident' })).toEqual({ ok: false, code: 'unknown_field' });
    expect(readRealtimePayload(ORG, null)).toEqual({ ok: false, code: 'invalid' });
    expect(readRealtimePayload(OTHER, payload)).toEqual({ ok: false, code: 'foreign_org' });
  });
});

describe('the wire format of the API relay', () => {
  it('body {kind:event, event} and routing key event.<org_id> in lower case', () => {
    const event = realtimeEvent(ORG, agentStatus());
    expect(JSON.parse(relayBody(event))).toEqual({ kind: 'event', event: agentStatus() });
    expect(relayRoutingKey({ ...event, org_id: ORG.toUpperCase() })).toBe(`event.${ORG}`);
  });
});
