// The row of an agent result (T-215): bounded again in the worker, whatever the message says.
import { describe, expect, it } from 'vitest';
import { type AgentResult, MAX_PAYLOAD_BYTES } from '../jobs/agent-result.ts';
import { toRow } from './agent-writer.ts';

const result: AgentResult = {
  v: 1,
  org_id: '0190a1b2-c3d4-7e5f-8a9b-000000000001',
  agent_id: '0190a1b2-c3d4-7e5f-8a9b-0000000000a1',
  check_id: '0190a1b2-c3d4-7e5f-8a9b-000000000002',
  env_id: '0190a1b2-c3d4-7e5f-8a9b-000000000003',
  at: 1_000_100,
  received_at: 1_000_150,
  outcome: 'fail',
  latency_ms: 12,
  status: 503,
  error: 'refused',
  payload: { v: 1, outcome: 'fail' },
};

describe('agent result row', () => {
  it('refuses buffered successes without the active HTTP comparison', () => {
    const config = { expect: { lte: 50 } };
    const ok = { ...result, outcome: 'ok' as const, error: null };
    expect(toRow(ok, 'agent:x', 0, config)).toMatchObject({
      outcome: 'no_data', error: 'agent_update_required', payload: { code: 'agent_update_required', subject: 'agent' },
    });
    const compact = { ...ok, payload: { details_dropped: true, bounds_supported: true } };
    expect(toRow(compact, 'agent:x', 0, config).outcome).toBe('ok');
    expect(toRow({ ...ok, payload: { details_dropped: true } }, 'agent:x', 0, config).outcome).toBe('no_data');
    const assertions = [{ name: 'json_path', ok: true, expected: '<= 50' }];
    expect(toRow({ ...ok, payload: { assertions } }, 'agent:x', 0, config).outcome).toBe('ok');
  });
  it('takes time, keys, outcome and details from the message, the location from the agent and the round from the grid', () => {
    expect(toRow(result, 'agent:x', 1_000_000)).toEqual({
      time: new Date(1_000_100),
      checkId: result.check_id,
      envId: result.env_id,
      location: 'agent:x',
      roundAt: new Date(1_000_000),
      outcome: 'fail',
      latencyMs: 12,
      status: 503,
      error: 'refused',
      payload: { v: 1, outcome: 'fail' },
    });
  });

  it('an ok result keeps no error; a payload above the table bound keeps only its outcome', () => {
    const big = { ...result, outcome: 'ok' as const, payload: { outcome: 'ok', pad: 'x'.repeat(MAX_PAYLOAD_BYTES) } };
    expect(toRow(big, 'agent:x', 0)).toMatchObject({ error: null, payload: { outcome: 'ok', details_dropped: true } });
  });

  it('an error is cut to 1000 code points', () => {
    expect(toRow({ ...result, error: '😀'.repeat(1000) + 'x' }, 'agent:x', 0).error).toBe('😀'.repeat(1000));
  });
});
