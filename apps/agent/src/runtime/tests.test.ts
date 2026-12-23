import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentCheck as AgentCheckSchema, TestResult } from '@dozor/contracts/agent-protocol';
import { AddressGate, agentPolicy } from '../checks/network.ts';
import type { RunContext, RunOutput } from '../checks/runners.ts';
import { silentLogger } from '../log/log.ts';
import { REDACTED } from '../log/redaction.ts';
import { testAnswerOf, withoutSecrets, type TestResultMessage } from '../results/test-answer.ts';
import type { AgentCheck } from './kinds.ts';
import { MemoryLimiter } from './limiter.ts';
import { SecretStore } from './secrets.ts';
import { MAX_TESTS_AT_ONCE, TEST_DEADLINE_GRACE_MS, TestRunner } from './tests.ts';

const REQ = '33333333-3333-4333-8333-333333333333';
const ENV = '22222222-2222-4222-8222-222222222222';
const OTHER_ENV = '44444444-4444-4444-8444-444444444444';
const req = (n: number): string => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;

const tcp = (id = REQ, extra: Partial<AgentCheck> = {}): AgentCheck =>
  AgentCheckSchema.parse({
    id,
    kind: 'tcp',
    env_ids: [ENV],
    targets: [{ env_id: ENV, base_url: null }],
    interval_s: 60,
    timeout_ms: 1000,
    config: { host: '10.0.0.5', port: 5432 },
    ...extra,
  });

const pg = (id = REQ): AgentCheck =>
  AgentCheckSchema.parse({ ...tcp(id), kind: 'postgres', config: { host: '10.0.0.5', port: 5432, db: 'app', user: 'u', password: { secret: 'pg' }, ssl: false, reject_unauthorized: true } });

const connected: RunOutput = {
  raw: { family: 'cloud', kind: 'tcp', result: { kind: 'connected', ok: true, error: null, latencyMs: 3, phases: { dns: 1, tcp: 2, tls: null, ttfb: null }, banner: null } },
  state: { kept: true },
  dial: null,
};

function setup(run: (context: RunContext) => Promise<RunOutput>, limiter = new MemoryLimiter(1024 * 1024 * 1024, 64)) {
  const sent: TestResultMessage[] = [];
  const secrets = new SecretStore();
  let open = true;
  const runner = new TestRunner({
    limiter,
    run,
    gate: new AddressGate(agentPolicy(['10.0.0.0/8'], [])),
    secrets,
    send: (message) => {
      if (!open) return false;
      sent.push(message);
      return true;
    },
    log: silentLogger,
  });
  return { runner, sent, secrets, limiter, close: () => (open = false) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('check.test on the agent', () => {
  it('runs the draft once and answers with its request id, in the contract; no state is read', async () => {
    const contexts: RunContext[] = [];
    const { runner, sent } = setup((context) => {
      contexts.push(context);
      return Promise.resolve(connected);
    });
    await runner.handle(REQ.toUpperCase(), tcp());
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.previous).toBeNull();
    expect(contexts[0]?.target).toEqual({ env_id: ENV, base_url: null });
    expect(sent).toHaveLength(1);
    expect(TestResult.safeParse(sent[0]).success).toBe(true);
    expect(sent[0]).toMatchObject({ type: 'test.result', request_id: REQ, ok: true, latency_ms: 3, phases: { dns: 1, tcp: 2, tls: null, ttfb: null }, error: null });
    expect(runner.size).toBe(0);
  });

  it('a check it does not understand is answered unsupported, a malformed draft invalid; nothing runs', async () => {
    const run = vi.fn(() => Promise.resolve(connected));
    const { runner, sent } = setup(run);
    await runner.handle(REQ, null);
    await runner.handle(req(2), tcp(req(3)));
    await runner.handle(req(4), tcp(req(4), { timeout_ms: 10_001 }));
    await runner.handle(req(5), tcp(req(5), { targets: [{ env_id: ENV, base_url: null }, { env_id: OTHER_ENV, base_url: null }], env_ids: [ENV, OTHER_ENV] }));
    await runner.handle(req(6), tcp(req(6), { targets: [{ env_id: OTHER_ENV, base_url: null }] }));
    expect(sent.map((m) => [m.request_id, m.error])).toEqual([
      [REQ, 'unsupported'],
      [req(2), 'invalid'],
      [req(4), 'invalid'],
      [req(5), 'invalid'],
      [req(6), 'invalid'],
    ]);
    expect(run).not.toHaveBeenCalled();
  });

  it('exactly at the longest time-out it runs', async () => {
    const { runner, sent } = setup(() => Promise.resolve(connected));
    await runner.handle(REQ, tcp(REQ, { timeout_ms: 10_000 }));
    expect(sent[0]?.ok).toBe(true);
  });

  it('uses only secrets it holds for the environment of the test; otherwise secret_missing and nothing runs', async () => {
    const seen: (string | undefined)[] = [];
    const { runner, sent, secrets } = setup((context) => {
      seen.push(context.secret('pg'));
      return Promise.resolve(connected);
    });
    secrets.set({ name: 'pg', envId: OTHER_ENV }, 'other-env-value');
    await runner.handle(req(1), pg(req(1)));
    expect(sent[0]).toMatchObject({ request_id: req(1), ok: false, error: 'secret_missing' });
    expect(seen).toEqual([]);
    secrets.set({ name: 'pg', envId: null }, '');
    await runner.handle(req(2), pg(req(2)));
    expect(sent[1]).toMatchObject({ error: 'secret_missing' });
    secrets.set({ name: 'pg', envId: ENV }, 'the-env-value');
    await runner.handle(req(3), pg(req(3)));
    expect(seen).toEqual(['the-env-value']);
    expect(sent[2]).toMatchObject({ request_id: req(3), ok: true });
  });

  it(`runs at most ${String(MAX_TESTS_AT_ONCE)} at once: more are busy at once, a running request id again is ignored`, async () => {
    const finish: (() => void)[] = [];
    const { runner, sent } = setup(() => new Promise<RunOutput>((resolve) => finish.push(() => resolve(connected))));
    const first = runner.handle(req(1), tcp(req(1)));
    const second = runner.handle(req(2), tcp(req(2)));
    await runner.handle(req(1), tcp(req(1)));
    await runner.handle(req(3), tcp(req(3)));
    expect(sent.map((m) => [m.request_id, m.error])).toEqual([[req(3), 'busy']]);
    expect(runner.size).toBe(2);
    await vi.waitFor(() => expect(finish).toHaveLength(2));
    for (const done of finish) done();
    await Promise.all([first, second]);
    expect(sent.map((m) => m.request_id).sort()).toEqual([req(1), req(2), req(3)].sort());
    expect(runner.size).toBe(0);
    // room again
    await runner.handle(req(4), tcp(req(4)));
    await vi.waitFor(() => expect(finish).toHaveLength(3));
    finish[2]?.();
  });

  it('a run that does not end in its time-out is answered timeout, and keeps its limiter slot until it ends', async () => {
    vi.useFakeTimers();
    const gate: { end: (() => void) | null } = { end: null };
    const limiter = new MemoryLimiter(1024 * 1024 * 1024, 64);
    const { runner, sent } = setup(() => new Promise<RunOutput>((resolve) => (gate.end = () => resolve(connected))), limiter);
    const handled = runner.handle(REQ, tcp(REQ, { timeout_ms: 1000 }));
    await vi.advanceTimersByTimeAsync(1000 + TEST_DEADLINE_GRACE_MS - 1);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await handled;
    expect(sent).toMatchObject([{ request_id: REQ, ok: false, error: 'timeout' }]);
    expect(limiter.running).toBe(1);
    expect(gate.end).not.toBeNull();
    gate.end?.();
    await vi.waitFor(() => expect(limiter.running).toBe(0));
    // the late end is never answered
    expect(sent).toHaveLength(1);
  });

  it('a test that cannot get room in the limiter within its deadline is answered timeout', async () => {
    vi.useFakeTimers();
    const limiter = new MemoryLimiter(1, 1);
    const hold = await limiter.acquire(1);
    const run = vi.fn(() => Promise.resolve(connected));
    const { runner, sent } = setup(run, limiter);
    const handled = runner.handle(REQ, tcp());
    await vi.advanceTimersByTimeAsync(1000 + TEST_DEADLINE_GRACE_MS);
    await handled;
    expect(sent).toMatchObject([{ error: 'timeout' }]);
    expect(run).not.toHaveBeenCalled();
    expect(limiter.waiting).toBe(0);
    hold();
  });

  it('a run that throws is internal_error; a stopped runner answers nothing', async () => {
    const { runner, sent } = setup(() => Promise.reject(new Error('boom')));
    await runner.handle(req(1), tcp(req(1)));
    expect(sent).toMatchObject([{ request_id: req(1), error: 'internal_error' }]);
    const stopped = setup(() => new Promise<RunOutput>(() => undefined));
    const pending = stopped.runner.handle(req(2), tcp(req(2)));
    stopped.runner.stop();
    await pending;
    await stopped.runner.handle(req(3), tcp(req(3)));
    expect(stopped.sent).toEqual([]);
  });

  it('without a connection the answer is lost (never buffered)', async () => {
    const { runner, sent, close } = setup(() => Promise.resolve(connected));
    close();
    await runner.handle(REQ, tcp());
    expect(sent).toEqual([]);
  });
});

describe('the answer of a test', () => {
  const dnsAnswer = (answers: string[], error: string | null = null): RunOutput => ({
    raw: {
      family: 'cloud',
      kind: 'dns',
      result: {
        kind: 'answer',
        ok: error === null,
        error: error === null ? null : { key: 'checks.dns.unexpected_answer', text: error, params: {} },
        conditions: [{ kind: 'expect_cidr', ok: error === null }],
        latencyMs: 12.5,
        phases: { dns: 12.5, tcp: null, tls: null, ttfb: null },
        answers,
        answersTotal: answers.length,
      },
    },
    state: null,
    dial: null,
  });

  it('carries the answers of DNS as the preview and the conditions as assertions', () => {
    const answer = testAnswerOf(REQ, ENV, dnsAnswer(['10.0.0.1', '10.0.0.2']), Date.now(), []);
    expect(TestResult.safeParse(answer).success).toBe(true);
    expect(answer).toMatchObject({ ok: true, body_preview: '10.0.0.1\n10.0.0.2', assertions: [{ name: 'expect_cidr', ok: true }], latency_ms: 13, status: null });
  });

  it('never carries a secret value the run could use, also escaped as JSON; a short value is left (as in the logs)', () => {
    const secret = 'pa"ss-word-123';
    const escaped = JSON.stringify(secret).slice(1, -1);
    const answer = testAnswerOf(REQ, ENV, dnsAnswer([`echo ${secret}`, `json ${escaped}`], `got ${secret}`), Date.now(), [secret, 'abc']);
    expect(JSON.stringify(answer)).not.toContain('ss-word-123');
    expect(answer.body_preview).toBe(`echo ${REDACTED}\njson ${REDACTED}`);
    expect(answer.error).toContain(REDACTED);
    expect(withoutSecrets('abc abc', ['abc'])).toBe('abc abc');
  });

  it('cuts the preview to the contract after the redaction', () => {
    const long = 'x'.repeat(5000);
    const answer = testAnswerOf(REQ, ENV, dnsAnswer([long]), Date.now(), []);
    expect(answer.body_preview).toHaveLength(4096);
    expect(TestResult.safeParse(answer).success).toBe(true);
  });

  it('a result of the agent itself is not ok and says why', () => {
    const answer = testAnswerOf(REQ, ENV, { raw: { family: 'agent', kind: 'http', code: 'base_url_missing', params: {} }, state: null, dial: null }, Date.now(), []);
    expect(answer).toMatchObject({ ok: false, error: 'base_url_missing', latency_ms: null });
  });

  it('a run the agent stopped is cancelled', () => {
    const answer = testAnswerOf(REQ, ENV, { raw: { family: 'cloud', kind: 'tcp', result: { kind: 'cancelled' } }, state: null, dial: null }, Date.now(), []);
    expect(answer).toMatchObject({ ok: false, error: 'cancelled' });
  });
});
