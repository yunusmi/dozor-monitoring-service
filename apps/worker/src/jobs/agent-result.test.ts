// The message of an agent result (T-215): what the worker accepts from dozor.agent.results, and the queue it declares.
import { describe, expect, it } from 'vitest';
import {
  AGENT_RESULTS_DEAD_QUEUE,
  AGENT_RESULTS_QUEUE,
  AGENT_RESULTS_QUEUE_ARGUMENTS,
  type AgentResult,
  agentResultId,
  assertAgentResultTopology,
  decodeAgentResult,
  encodeAgentResult,
  MAX_AGENT_RESULT_BYTES,
} from './agent-result.ts';

const result: AgentResult = {
  v: 1,
  org_id: '0190a1b2-c3d4-7e5f-8a9b-000000000001',
  agent_id: '0190a1b2-c3d4-7e5f-8a9b-0000000000a1',
  check_id: '0190a1b2-c3d4-7e5f-8a9b-000000000002',
  env_id: '0190a1b2-c3d4-7e5f-8a9b-000000000003',
  at: 1_000_000,
  received_at: 1_000_050,
  outcome: 'fail',
  latency_ms: 12,
  status: 503,
  error: 'refused',
  payload: { v: 1, outcome: 'fail', details: { status: 503 } },
};

const body = (value: unknown): Buffer => Buffer.from(JSON.stringify(value), 'utf8');

describe('agent result message', () => {
  it('round-trips, nulls included', () => {
    expect(decodeAgentResult(encodeAgentResult(result))).toEqual(result);
    const bare = { ...result, latency_ms: null, status: null, error: null, payload: null, outcome: 'no_data' as const };
    expect(decodeAgentResult(encodeAgentResult(bare))).toEqual(bare);
  });

  it.each([
    ['not JSON', Buffer.from('{')],
    ['an array', body([])],
    ['null', body(null)],
    ['another version', body({ ...result, v: 2 })],
    ['an unknown field', body({ ...result, extra: 1 })],
    ['a missing field', body({ ...result, received_at: undefined })],
    ['an upper-case id', body({ ...result, org_id: result.org_id.toUpperCase() })],
    ['an id that is not a uuid', body({ ...result, agent_id: 'agent' })],
    ['an unknown outcome', body({ ...result, outcome: 'down' })],
    ['a fractional time', body({ ...result, at: 1.5 })],
    ['a negative latency', body({ ...result, latency_ms: -1 })],
    ['a status out of range', body({ ...result, status: 99 })],
    ['an error of 1001 characters', body({ ...result, error: 'x'.repeat(1001) })],
    ['an error of 1001 code points of two UTF-16 units each', body({ ...result, error: '😀'.repeat(1001) })],
    ['a payload that is an array', body({ ...result, payload: [1] })],
    ['a body above the bound', body({ ...result, payload: { pad: 'x'.repeat(MAX_AGENT_RESULT_BYTES) } })],
  ])('refuses %s', (_name, message) => {
    expect(decodeAgentResult(message)).toBeNull();
  });

  it('accepts an error of 1000 code points, also of two UTF-16 units each (the API cuts by code points)', () => {
    expect(decodeAgentResult(body({ ...result, error: '😀'.repeat(1000) }))?.error).toBe('😀'.repeat(1000));
    expect(decodeAgentResult(body({ ...result, error: 'é'.repeat(1000) }))?.error).toBe('é'.repeat(1000));
  });

  it('the id of a run is the de-duplication key: agent, check, environment, at', () => {
    expect(agentResultId(result)).toBe(`${result.agent_id}/${result.check_id}/${result.env_id}/${result.at}`);
  });

  it('declares the dead-letter queue first, then the quorum queue with a single active consumer, dead-lettered to it', async () => {
    const declared: { name: string; options: unknown }[] = [];
    await assertAgentResultTopology({
      assertQueue: (name: string, options?: unknown) => {
        declared.push({ name, options });
        return Promise.resolve({ queue: name, messageCount: 0, consumerCount: 0 });
      },
    });
    expect(declared.map((d) => d.name)).toEqual([AGENT_RESULTS_DEAD_QUEUE, AGENT_RESULTS_QUEUE]);
    expect(declared[1]?.options).toEqual({ durable: true, arguments: { ...AGENT_RESULTS_QUEUE_ARGUMENTS } });
    expect(AGENT_RESULTS_QUEUE_ARGUMENTS).toMatchObject({
      'x-queue-type': 'quorum',
      'x-single-active-consumer': true,
      'x-overflow': 'reject-publish',
      'x-dead-letter-exchange': '',
      'x-dead-letter-routing-key': AGENT_RESULTS_DEAD_QUEUE,
    });
  });
});
