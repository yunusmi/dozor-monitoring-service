import { describe, expect, it } from 'vitest';
import { CheckResult } from '@dozor/contracts/agent-protocol';
import { POSTGRES_CODE_SUBJECTS } from '@dozor/checkers/postgres';
import { REDIS_CODE_SUBJECTS } from '@dozor/checkers/redis';
import { RABBIT_CODE_SUBJECTS } from '@dozor/checkers/rabbitmq';
import type { CodeSubjects } from '@dozor/checkers/data-shared';
import type { RawRun } from '../checks/runners.ts';
import { encodeAgentMessage } from '../protocol/messages.ts';
import { boundedJson, toResultMessage, withoutDetails } from './map.ts';

const CHECK = '11111111-1111-4111-8111-111111111111';
const ENV = '22222222-2222-4222-8222-222222222222';
const AT = Date.parse('2026-12-02T10:00:00.000Z');
const phases = { dns: 1, tcp: 2, tls: 3, ttfb: 4 };

function map(raw: RawRun, dial: 'not_found' | 'resolver_broken' | 'denied' | null = null) {
  const mapped = toResultMessage({ checkId: CHECK, envId: ENV, raw, dial, startedAtMs: AT, droppedTotal: 0 });
  if (mapped !== null) expect(CheckResult.safeParse(mapped.message).success).toBe(true);
  return mapped;
}

const payloadOf = (raw: RawRun, dial: 'not_found' | 'resolver_broken' | 'denied' | null = null) => map(raw, dial)?.message.payload as Record<string, unknown>;

describe('mapping of checker results (one owner)', () => {
  it('keeps the time of the run, not the time of sending', () => {
    const payload = payloadOf({ family: 'data', kind: 'postgres', subjects: POSTGRES_CODE_SUBJECTS, result: { ok: true, latency_ms: 12, error: null, payload: { server_version: '16.4' } } });
    expect(payload.at).toBe('2026-12-02T10:00:00.000Z');
  });

  it('a data code about the target is a failure with an error text', () => {
    const mapped = map({ family: 'data', kind: 'redis', subjects: REDIS_CODE_SUBJECTS, result: { ok: false, latency_ms: 5, error: { code: 'hit_rate_low', params: { hit_rate_pct: 50, min_hit_rate: 80 } }, payload: { violations: ['hit_rate_low'] } } });
    expect(mapped?.message.ok).toBe(false);
    expect(mapped?.message.error).toBe('hit_rate_low (hit_rate_pct=50, min_hit_rate=80)');
    expect(mapped?.outcome).toBe('fail');
    expect(mapped?.judgesTarget).toBe(true);
    const payload = mapped?.message.payload as Record<string, unknown>;
    expect(payload.subject).toBe('target');
    expect(payload.assertions).toEqual([{ name: 'hit_rate_low', ok: false }]);
  });

  it('every code that does not judge the target is no_data, never a failure of the target', () => {
    const families: [RawRun['kind'], CodeSubjects<string>][] = [
      ['postgres', POSTGRES_CODE_SUBJECTS],
      ['redis', REDIS_CODE_SUBJECTS],
      ['rabbitmq', RABBIT_CODE_SUBJECTS],
    ];
    let seen = 0;
    for (const [kind, subjects] of families) {
      for (const [code, subject] of Object.entries(subjects)) {
        if (code === 'aborted') continue;
        const mapped = map({ family: 'data', kind: kind as 'postgres', subjects, result: { ok: false, latency_ms: 1, error: { code, params: {} }, payload: null } });
        const payload = mapped?.message.payload as Record<string, unknown>;
        expect(mapped?.outcome).toBe(subject === 'target' ? 'fail' : 'no_data');
        expect(payload.judges_target).toBe(subject === 'target');
        expect(payload.subject).toBe(subject);
        if (subject !== 'target') seen += 1;
      }
    }
    expect(seen).toBeGreaterThan(10);
  });

  it('an unknown data code counts as the target (a doubt never hides an outage)', () => {
    expect(map({ family: 'data', kind: 'redis', subjects: REDIS_CODE_SUBJECTS, result: { ok: false, latency_ms: 1, error: { code: 'brand_new', params: {} }, payload: null } })?.outcome).toBe('fail');
  });

  it('a run the agent aborted is not sent at all', () => {
    expect(map({ family: 'data', kind: 'redis', subjects: REDIS_CODE_SUBJECTS, result: { ok: false, latency_ms: 1, error: { code: 'aborted', params: {} }, payload: null } })).toBeNull();
    expect(map({ family: 'cloud', kind: 'tcp', result: { kind: 'cancelled' } })).toBeNull();
    expect(
      map({ family: 'infra', kind: 'kafka', result: { outcome: 'no_data', level: 'no_data', latencyMs: 1, error: { code: 'aborted', params: {} }, conditions: [], payload: null, state: null } }),
    ).toBeNull();
  });

  it('carries the reason of the address decision', () => {
    const payload = payloadOf({ family: 'data', kind: 'postgres', subjects: POSTGRES_CODE_SUBJECTS, result: { ok: false, latency_ms: 1, error: { code: 'dial_failed', params: {} }, payload: null } }, 'not_found');
    expect(payload.dial_reason).toBe('not_found');
    expect(payload.params).toEqual({ dial_reason: 'not_found' });
    const denied = map({ family: 'data', kind: 'postgres', subjects: POSTGRES_CODE_SUBJECTS, result: { ok: false, latency_ms: 1, error: { code: 'network_denied', params: {} }, payload: null } }, 'denied');
    expect(denied?.outcome).toBe('no_data');
  });

  it('http: phases, assertions and the text of BUSINESS_LOGIC 3', () => {
    const mapped = map({
      family: 'cloud',
      kind: 'http',
      result: {
        kind: 'response',
        ok: false,
        error: { key: 'checks.http.status', text: 'HTTP 503', params: { status: 503 } },
        conditions: [{ kind: 'status', ok: false, expected: '200', actual: 503 }],
        status: 503,
        latencyMs: 40,
        phases,
        hops: [{ status: 503, phases }],
        tlsVersion: 'TLSv1.3',
        body: { state: 'complete', wireBytes: 10, preview: 'customer data' },
      },
    });
    expect(mapped?.message.error).toBe('HTTP 503');
    expect(mapped?.message.latency_ms).toBe(40);
    const payload = mapped?.message.payload as Record<string, unknown>;
    expect(payload.phases).toEqual(phases);
    expect(payload.assertions).toEqual([{ name: 'status', ok: false, expected: '200', actual: 503 }]);
    // no body preview leaves the agent
    expect(JSON.stringify(payload)).not.toContain('customer data');
  });

  it('http: a failure of the probe itself does not judge the target', () => {
    const base = { kind: 'failed' as const, ok: false as const, cause: 'network_error' as const, latencyMs: 3, phases, conditions: [], hops: [] };
    expect(map({ family: 'cloud', kind: 'http', result: { ...base, code: 'EMFILE', judgesTarget: false, error: { key: 'checks.net.error', text: 'EMFILE', params: {} } } })?.outcome).toBe('no_data');
    expect(map({ family: 'cloud', kind: 'http', result: { ...base, code: 'ECONNREFUSED', judgesTarget: true, error: { key: 'checks.net.error', text: 'ECONNREFUSED', params: {} } } })?.outcome).toBe('fail');
  });

  it('a refusal of the policy or of the config is no_data', () => {
    const mapped = map({ family: 'cloud', kind: 'tcp', result: { kind: 'refused', ok: false, reason: 'address_forbidden', hop: 0, error: { key: 'checks.net.address_forbidden', text: null, params: {} } } });
    expect(mapped?.outcome).toBe('no_data');
    expect((mapped?.message.payload as Record<string, unknown>).subject).toBe('agent');
  });

  it('infra: conditions become assertions; codes outside the target are no_data', () => {
    const conditions = [
      { name: 'brokers', level: 'ok' as const, reason: null, params: {} },
      { name: 'lag', level: 'critical' as const, reason: 'lag_over', params: { group: 'g1', lag: 9000 } },
    ];
    const mapped = map({ family: 'infra', kind: 'kafka', result: { outcome: 'fail', level: 'critical', latencyMs: 9, error: null, conditions, payload: { groups: 1 }, state: null } });
    expect(mapped?.outcome).toBe('fail');
    expect(mapped?.message.error).toBe('lag: critical (lag_over)');
    const payload = mapped?.message.payload as Record<string, unknown>;
    expect(payload.level).toBe('critical');
    expect((payload.assertions as unknown[]).length).toBe(2);
    for (const code of ['address_refused', 'too_large', 'config_invalid', 'secret_missing', 'options_invalid', 'unsupported'] as const) {
      const failed = map({ family: 'infra', kind: 'k8s', result: { outcome: 'fail', level: 'failed', latencyMs: 1, error: { code, params: {} }, conditions: [], payload: null, state: null } });
      expect(failed?.outcome).toBe('no_data');
      expect(failed?.judgesTarget).toBe(false);
    }
    const unavailable = map({ family: 'infra', kind: 'node', result: { outcome: 'fail', level: 'failed', latencyMs: 1, error: { code: 'address_unavailable', params: {} }, conditions: [], payload: null, state: null } }, 'resolver_broken');
    expect(unavailable?.outcome).toBe('fail');
    expect((unavailable?.message.payload as Record<string, unknown>).dial_reason).toBe('resolver_broken');
  });

  it('infra: a run that could not judge anything is no_data', () => {
    const conditions = [{ name: 'cpu', level: 'no_data' as const, reason: 'no_previous_sample', params: {} }];
    const mapped = map({ family: 'infra', kind: 'node', result: { outcome: 'no_data', level: 'no_data', latencyMs: 9, error: null, conditions, payload: {}, state: null } });
    expect(mapped?.outcome).toBe('no_data');
    expect(mapped?.judgesTarget).toBe(false);
    expect(mapped?.message.ok).toBe(false);
  });

  it('codes of the agent itself are no_data with their subject', () => {
    const mapped = map({ family: 'agent', kind: 'http', code: 'secret_missing', params: { field: 'headers' } });
    expect(mapped?.outcome).toBe('no_data');
    expect((mapped?.message.payload as Record<string, unknown>).subject).toBe('configuration');
  });

  it('bounds the payload so that it always passes the contract', () => {
    const hostile: Record<string, unknown> = { '\u0000': 1, __proto__x: 2 };
    let deep: Record<string, unknown> = hostile;
    for (let i = 0; i < 50; i += 1) {
      deep.next = { s: 'x'.repeat(50_000), list: Array.from({ length: 5000 }, (_v, j) => ({ j, bad: '\uD800' })) };
      deep = deep.next as Record<string, unknown>;
    }
    const mapped = map({ family: 'data', kind: 'postgres', subjects: POSTGRES_CODE_SUBJECTS, result: { ok: true, latency_ms: 700_000, error: null, payload: hostile } });
    expect(mapped?.message.latency_ms).toBe(600_000);
    expect(encodeAgentMessage(mapped?.message ?? withoutDetails({} as never))).not.toBeNull();
    expect(boundedJson(Number.NaN)).toBeNull();
    expect(boundedJson(10n)).toBe('10');
  });

  it('reports results lost by a full buffer', () => {
    const mapped = toResultMessage({ checkId: CHECK, envId: ENV, raw: { family: 'agent', kind: 'tcp', code: 'internal_error', params: {} }, dial: null, startedAtMs: AT, droppedTotal: 7 });
    expect((mapped?.message.payload as Record<string, unknown>).agent).toEqual({ dropped_results: 7 });
  });
});
