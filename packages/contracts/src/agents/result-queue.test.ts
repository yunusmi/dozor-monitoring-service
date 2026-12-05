// The agent result message between the API and the worker (T-215, shared since T-318): wire format v1, queue, arguments and bounds.
import { describe, expect, it } from 'vitest';
import {
  AGENT_RESULTS_DEAD_QUEUE,
  AGENT_RESULTS_DEAD_QUEUE_ARGUMENTS,
  AGENT_RESULTS_QUEUE,
  AGENT_RESULTS_QUEUE_ARGUMENTS,
  AgentResultMessage,
  agentResultId,
  MAX_AGENT_RESULT_BYTES,
  MAX_AGENT_RESULT_ERROR_CHARS,
  MAX_AGENT_RESULT_PAYLOAD_BYTES,
  parseAgentResult,
} from './index.ts';

const message: AgentResultMessage = {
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

describe('agent result message (wire format v1)', () => {
  it('the queue, its arguments and the bounds are the ones the broker already holds (a change needs a new queue)', () => {
    expect(AGENT_RESULTS_QUEUE).toBe('dozor.agent.results');
    expect(AGENT_RESULTS_DEAD_QUEUE).toBe('dozor.agent.results.dead');
    expect(AGENT_RESULTS_QUEUE_ARGUMENTS).toEqual({
      'x-queue-type': 'quorum',
      'x-single-active-consumer': true,
      'x-delivery-limit': 20,
      'x-max-length': 1_000_000,
      'x-max-length-bytes': 2_147_483_648,
      'x-overflow': 'reject-publish',
      'x-dead-letter-exchange': '',
      'x-dead-letter-routing-key': 'dozor.agent.results.dead',
      'x-dead-letter-strategy': 'at-least-once',
    });
    expect(AGENT_RESULTS_DEAD_QUEUE_ARGUMENTS).toEqual({ 'x-queue-type': 'quorum', 'x-message-ttl': 604_800_000, 'x-max-length': 100_000, 'x-overflow': 'drop-head' });
    expect(MAX_AGENT_RESULT_BYTES).toBe(65_536);
    expect(MAX_AGENT_RESULT_PAYLOAD_BYTES).toBe(40_000);
    expect(MAX_AGENT_RESULT_ERROR_CHARS).toBe(1000);
  });

  it('reads a v1 message as JSON text has it, nulls included, and keeps every field', () => {
    const text = '{"v":1,"org_id":"0190a1b2-c3d4-7e5f-8a9b-000000000001","agent_id":"0190a1b2-c3d4-7e5f-8a9b-0000000000a1",'
      + '"check_id":"0190a1b2-c3d4-7e5f-8a9b-000000000002","env_id":"0190a1b2-c3d4-7e5f-8a9b-000000000003","at":1000000,'
      + '"received_at":1000050,"outcome":"fail","latency_ms":12,"status":503,"error":"refused","payload":{"v":1,"outcome":"fail","details":{"status":503}}}';
    expect(parseAgentResult(JSON.parse(text))).toEqual(message);
    const bare = { ...message, latency_ms: null, status: null, error: null, payload: null, outcome: 'no_data' as const };
    expect(parseAgentResult(bare)).toEqual(bare);
    expect(Object.keys(AgentResultMessage.shape)).toEqual(['v', 'org_id', 'agent_id', 'check_id', 'env_id', 'at', 'received_at', 'outcome', 'latency_ms', 'status', 'error', 'payload']);
  });

  it.each([
    ['an array', []],
    ['null', null],
    ['another version', { ...message, v: 2 }],
    ['an unknown field', { ...message, extra: 1 }],
    ['a missing field', { ...message, received_at: undefined }],
    ['an upper-case id', { ...message, org_id: message.org_id.toUpperCase() }],
    ['an id that is not a uuid', { ...message, agent_id: 'agent' }],
    ['an unknown outcome', { ...message, outcome: 'down' }],
    ['a fractional time', { ...message, at: 1.5 }],
    ['a negative time', { ...message, at: -1 }],
    ['a time past the Date range', { ...message, received_at: 8.64e15 + 1 }],
    ['NaN as latency', { ...message, latency_ms: Number.NaN }],
    ['a negative latency', { ...message, latency_ms: -1 }],
    ['a latency above 10 minutes', { ...message, latency_ms: 600_001 }],
    ['a status out of range', { ...message, status: 600 }],
    ['an error of 1001 characters', { ...message, error: 'x'.repeat(1001) }],
    ['an error of 1001 code points of two UTF-16 units each', { ...message, error: '😀'.repeat(1001) }],
    ['a payload that is an array', { ...message, payload: [1] }],
  ])('refuses %s', (_name, value) => {
    expect(parseAgentResult(value)).toBeNull();
  });

  it('accepts the bounds exactly: 1000 code points of error (also of two UTF-16 units each), latency 10 minutes, status 100 and 599', () => {
    expect(parseAgentResult({ ...message, error: '😀'.repeat(1000) })?.error).toBe('😀'.repeat(1000));
    expect(parseAgentResult({ ...message, error: 'x'.repeat(1000) })?.error).toBe('x'.repeat(1000));
    expect(parseAgentResult({ ...message, latency_ms: 600_000, status: 100 })).not.toBeNull();
    expect(parseAgentResult({ ...message, status: 599, at: 0, received_at: 8.64e15 })).not.toBeNull();
  });

  it('the id of a run is the de-duplication key: agent, check, environment, at', () => {
    expect(agentResultId(message)).toBe(`${message.agent_id}/${message.check_id}/${message.env_id}/${message.at}`);
  });
});
