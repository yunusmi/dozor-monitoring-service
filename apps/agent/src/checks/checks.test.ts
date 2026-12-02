import { describe, expect, it } from 'vitest';
import { K8S_RULES, KAFKA_RULES, NODE_RULES, OUTCOME_RULES, PROVISIONAL_RULES, RABBIT_POLICY, REDIS_POLICY, RULES_STATUS } from './rules.ts';
import { AddressGate, agentPolicy } from './network.ts';
import { runCheck, type RunContext } from './runners.ts';
import type { AgentCheck } from '../runtime/kinds.ts';

const policy = agentPolicy(['10.0.0.0/8'], ['10.9.0.0/16']);
const never = new AbortController().signal;

describe('provisional rule sets', () => {
  it('are frozen at every depth and marked with the open questions', () => {
    expect(RULES_STATUS).toContain('Q-47');
    expect(RULES_STATUS).toContain('Q-59');
    const walk = (value: unknown): void => {
      if (typeof value !== 'object' || value === null) return;
      expect(Object.isFrozen(value)).toBe(true);
      for (const item of Object.values(value)) walk(item);
    };
    walk(PROVISIONAL_RULES);
    expect(() => {
      (KAFKA_RULES as { atThreshold: string }).atThreshold = 'passes';
    }).toThrow();
  });

  it('are exactly one set per group (pinned: a change is a decision of the owner)', () => {
    expect(OUTCOME_RULES).toEqual({ denied: 'fail', partlyDenied: 'fail', addressRefused: 'no_data', partlyUnreachable: 'fail', overLimit: 'no_data', unsupported: 'no_data' });
    expect(REDIS_POLICY).toEqual({ noTraffic: 'ok', unlimitedMemory: 'ok', hitRateWindow: 'between_runs' });
    expect(RABBIT_POLICY).toEqual({ queuesWithoutStats: 'ignore', emptyQueuesWithoutConsumers: 'ignore', brokerAlarm: 'fail' });
    expect(KAFKA_RULES.atThreshold).toBe('fails');
    expect(KAFKA_RULES.allowPlainWithoutTls).toBe(false);
    expect(K8S_RULES.restartsAtLimit).toBe('passes');
    expect(NODE_RULES.withoutPreviousSample).toBe('skip_cpu');
    // limits of the agent never alert: they are not the target
    expect(OUTCOME_RULES.addressRefused).toBe('no_data');
    expect(OUTCOME_RULES.overLimit).toBe('no_data');
  });
});

describe('address gate', () => {
  it('gives an allowed address of a name, and the reason when there is none', async () => {
    const answers: Record<string, string[] | { code: string }> = {
      ok: ['fe80::1', '10.1.2.3'],
      public: ['8.8.8.8'],
      denied: ['10.9.1.1'],
      missing: { code: 'ENOTFOUND' },
      broken: { code: 'EAI_AGAIN' },
      empty: [],
    };
    const gate = new AddressGate(policy, (host) => {
      const answer = answers[host];
      if (answer === undefined) return Promise.reject(Object.assign(new Error('x'), { code: 'ENOTFOUND' }));
      return Array.isArray(answer) ? Promise.resolve(answer) : Promise.reject(Object.assign(new Error('x'), answer));
    });
    expect(await gate.decide('ok', 5432, never)).toEqual({ ok: true, address: '10.1.2.3' });
    expect(await gate.decide('public', 5432, never)).toEqual({ ok: false, reason: 'denied' });
    expect(await gate.decide('denied', 5432, never)).toEqual({ ok: false, reason: 'denied' });
    expect(await gate.decide('missing', 5432, never)).toEqual({ ok: false, reason: 'not_found' });
    expect(await gate.decide('broken', 5432, never)).toEqual({ ok: false, reason: 'resolver_broken' });
    expect(await gate.decide('empty', 5432, never)).toEqual({ ok: false, reason: 'not_found' });
    expect(await gate.decide('10.4.4.4', 5432, never)).toEqual({ ok: true, address: '10.4.4.4' });
    expect(await gate.decide('[::1]', 5432, never)).toEqual({ ok: false, reason: 'denied' });
    expect(await gate.decide('169.254.169.254', 80, never)).toEqual({ ok: false, reason: 'denied' });
  });
});

describe('runners', () => {
  const ENV = '22222222-2222-4222-8222-222222222222';
  const base = { id: '11111111-1111-4111-8111-111111111111', env_ids: [ENV], targets: [{ env_id: ENV, base_url: null }], interval_s: 30, timeout_ms: 2000 };
  const context = (check: AgentCheck, resolve: (host: string) => Promise<string[]>): RunContext => ({
    check,
    target: { env_id: ENV, base_url: null },
    signal: never,
    secret: () => undefined,
    previous: null,
    nowMs: Date.now(),
    gate: new AddressGate(policy, resolve),
  });

  it('http without a base URL for the environment is a config problem of the agent, not a run', async () => {
    const check = { ...base, kind: 'http', config: { method: 'GET', path: '/health', expect: { status: 200 } } } as AgentCheck;
    const output = await runCheck(context(check, () => Promise.resolve([])));
    expect(output.raw).toEqual({ family: 'agent', kind: 'http', code: 'base_url_missing', params: {} });
  });

  it('postgres with a name that does not exist records the reason, and a missing secret is reported as such', async () => {
    const check = { ...base, kind: 'postgres', config: { host: 'nowhere.internal', port: 5432, db: 'app', user: 'u', password: { secret: 'pg' }, ssl: false, reject_unauthorized: true } } as AgentCheck;
    const output = await runCheck(context(check, () => Promise.reject(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))));
    expect(output.raw.family).toBe('data');
    if (output.raw.family === 'data') expect(output.raw.result.error?.code).toBe('secret_missing');
    const withSecret = await runCheck({ ...context(check, () => Promise.reject(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))), secret: () => 'pw-value' });
    expect(withSecret.dial).toBe('not_found');
    if (withSecret.raw.family === 'data') expect(withSecret.raw.result.error?.code).toBe('dial_failed');
  });

  it('k8s without the token secret is secret_missing (configuration), not options_invalid', async () => {
    const check = {
      ...base,
      kind: 'k8s',
      config: { api_url: 'https://10.0.0.1:6443', token: { secret: 'kube' }, namespace: 'default', selector: 'app=web', min_ready_pct: 100, max_restarts_10m: 3 },
    } as AgentCheck;
    let asked = false;
    const output = await runCheck(context(check, () => ((asked = true), Promise.resolve(['10.0.0.1']))));
    expect(output.raw).toEqual({ family: 'agent', kind: 'k8s', code: 'secret_missing', params: { field: 'token' } });
    expect(asked).toBe(false);
  });

  it('kafka: a broker outside the allowed networks is refused by the agent policy (address_refused)', async () => {
    const check = { ...base, kind: 'kafka', config: { brokers: ['8.8.8.8:9092'], tls: false, min_brokers: 1, groups: '*', max_lag: 5000 } } as AgentCheck;
    const output = await runCheck(context(check, () => Promise.resolve([])));
    expect(output.dial).toBe('denied');
    if (output.raw.family === 'infra') {
      expect(output.raw.result.error?.code).toBe('address_refused');
      expect(output.raw.result.outcome).toBe('no_data');
    } else expect.unreachable();
  });
});
