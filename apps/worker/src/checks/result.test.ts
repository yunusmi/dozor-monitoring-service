import type { CheckRun } from '@dozor/checkers/node';
import { describe, expect, it } from 'vitest';
import { boundedJson, runnerResult, toRunResult } from './result.ts';

const subjects = { auth_failed: 'target', network_denied: 'policy', dial_failed: 'target' } as const;

describe('toRunResult', () => {
  it('data checkers: a code about the target fails, a code about the policy is no_data, an unknown code fails', () => {
    const data = (code: string) =>
      toRunResult({ family: 'data', kind: 'postgres', subjects, result: { ok: false, latency_ms: 12.4, error: { code, params: { host: 'db.example.com' } }, payload: null } });
    expect(data('auth_failed')).toMatchObject({ outcome: 'fail', latencyMs: 12, error: 'auth_failed (host=db.example.com)' });
    expect(data('network_denied')).toMatchObject({ outcome: 'no_data', payload: { subject: 'policy', judges_target: false } });
    expect(data('something_new')).toMatchObject({ outcome: 'fail', payload: { subject: 'target' } });
  });

  it('a run the checker reports as aborted is not a result', () => {
    expect(toRunResult({ family: 'data', kind: 'redis', subjects, result: { ok: false, latency_ms: 0, error: { code: 'aborted', params: {} }, payload: null } })).toBeNull();
  });

  it('the reason a name was not given goes with a failed dial', () => {
    const result = toRunResult(
      { family: 'data', kind: 'redis', subjects, result: { ok: false, latency_ms: 1, error: { code: 'dial_failed', params: {} }, payload: null } },
      'not_found',
    );
    expect(result).toMatchObject({ outcome: 'fail', error: 'dial_failed (dial_reason=not_found)', payload: { dial_reason: 'not_found' } });
  });

  it('infra checkers: conditions that are not ok become the error text', () => {
    const run: CheckRun<unknown> = {
      outcome: 'fail',
      level: 'critical',
      latencyMs: 40,
      error: null,
      conditions: [
        { name: 'lag', level: 'critical', reason: 'over_threshold', params: { lag: 9000 } },
        { name: 'brokers', level: 'ok', reason: null, params: {} },
      ],
      payload: null,
      state: null,
    } as unknown as CheckRun<unknown>;
    expect(toRunResult({ family: 'infra', kind: 'kafka', result: run })).toMatchObject({ outcome: 'fail', error: 'lag: critical (over_threshold)', payload: { level: 'critical' } });
  });

  it('a code of the runner is no_data and names its subject', () => {
    expect(runnerResult('k8s', 'secret_missing', { field: 'token' })).toMatchObject({
      outcome: 'no_data',
      error: 'secret_missing (field=token)',
      payload: { subject: 'configuration', judges_target: false, kind: 'k8s' },
    });
  });

  it('a payload is bounded: depth, list length, text length, no __proto__', () => {
    const deep = { a: { b: { c: { d: { e: { f: 1 } } } } } };
    expect(boundedJson(deep)).toEqual({ a: { b: { c: { d: { e: null } } } } });
    expect((boundedJson(Array.from({ length: 80 }, (_, i) => i)) as unknown[]).length).toBe(50);
    expect((boundedJson('x'.repeat(5000)) as string).length).toBe(2000);
    expect(boundedJson(JSON.parse('{"__proto__":{"x":1},"y":2}'))).toEqual({ y: 2 });
  });
});
