// check.test / test.result of the agent protocol (T-410).
import { describe, expect, it } from 'vitest';
import { AgentToServer, CheckTest, CheckTestEnvelope, ServerToAgent, TestResult } from './index.ts';

const ID = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
const ENV = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9f';

const check = { id: ID, env_ids: [ENV], targets: [{ env_id: ENV, base_url: null }], interval_s: 60, timeout_ms: 5000, kind: 'tcp', config: { host: '10.0.0.5', port: 5432 } };
const answer = {
  type: 'test.result',
  request_id: ID,
  ok: true,
  status: null,
  latency_ms: 12,
  phases: { dns: null, tcp: 3, tls: null, ttfb: null },
  body_preview: null,
  assertions: [{ name: 'banner', ok: true }],
  error: null,
};

describe('check.test', () => {
  it('is a message of the server with a request id and one check', () => {
    expect(ServerToAgent.safeParse({ type: 'check.test', request_id: ID, check }).success).toBe(true);
    expect(CheckTest.safeParse({ type: 'check.test', request_id: 'nope', check }).success).toBe(false);
    expect(CheckTest.safeParse({ type: 'check.test', request_id: ID, check: { ...check, kind: 'heartbeat' } }).success).toBe(false);
  });
  it('has no place for a secret value: the config names secrets only', () => {
    const parsed = CheckTest.parse({
      type: 'check.test',
      request_id: ID,
      check: { ...check, kind: 'postgres', config: { host: 'db', port: 5432, db: 'app', user: 'u', password: { secret: 'pg', value: 'leak' }, ssl: true, reject_unauthorized: true } },
      secrets: [{ name: 'pg', value: 'leak' }],
    });
    expect(JSON.stringify(parsed)).not.toContain('leak');
  });
  it('the envelope keeps a check of an unknown kind for an answer', () => {
    expect(CheckTestEnvelope.safeParse({ type: 'check.test', request_id: ID, check: { kind: 'mysql' } }).success).toBe(true);
    expect(CheckTestEnvelope.safeParse({ type: 'check.test', check: {} }).success).toBe(false);
  });
});

describe('test.result', () => {
  it('is a message of the agent', () => {
    expect(AgentToServer.safeParse(answer).success).toBe(true);
  });
  it('is strict and bounded like the answer of POST /checks/test', () => {
    expect(TestResult.safeParse({ ...answer, extra: 1 }).success).toBe(false);
    expect(TestResult.safeParse({ ...answer, request_id: undefined }).success).toBe(false);
    expect(TestResult.safeParse({ ...answer, latency_ms: Number.NaN }).success).toBe(false);
    expect(TestResult.safeParse({ ...answer, latency_ms: -1 }).success).toBe(false);
    expect(TestResult.safeParse({ ...answer, latency_ms: 600_001 }).success).toBe(false);
    expect(TestResult.safeParse({ ...answer, status: 1000 }).success).toBe(false);
    expect(TestResult.safeParse({ ...answer, status: 1.5 }).success).toBe(false);
    expect(TestResult.safeParse({ ...answer, phases: { ...answer.phases, x: 1 } }).success).toBe(false);
    expect(TestResult.safeParse({ ...answer, body_preview: 'x'.repeat(4097) }).success).toBe(false);
    expect(TestResult.safeParse({ ...answer, body_preview: 'x'.repeat(4096) }).success).toBe(true);
    expect(TestResult.safeParse({ ...answer, error: 'e'.repeat(1001) }).success).toBe(false);
    expect(TestResult.safeParse({ ...answer, assertions: Array.from({ length: 51 }, () => ({ name: 'a', ok: true })) }).success).toBe(false);
    expect(TestResult.safeParse({ ...answer, assertions: [{ name: 'a'.repeat(201), ok: true }] }).success).toBe(false);
    expect(TestResult.safeParse({ ...answer, error: undefined }).success).toBe(false);
  });
});
