import { describe, expect, it } from 'vitest';
import { assertProbeBody, parseProbe, type HttpProbeBody } from './contract';

const ENV = '00000000-0000-4000-8000-000000000e01';
const SERVICE = '00000000-0000-4000-8000-000000000501';
const answer = (over: Record<string, unknown> = {}) => ({
  ok: true,
  status: 200,
  latency_ms: 92,
  phases: { dns: 1, tcp: 2, tls: 3, ttfb: 80 },
  body_preview: null,
  assertions: [],
  ...over,
});

describe('the probe answer (POST /checks/test)', () => {
  it('keeps the http status and the time', () => {
    expect(parseProbe(answer())).toEqual({ ok: true, status: 200, latencyMs: 92 });
    expect(parseProbe(answer({ ok: false, status: 503, latency_ms: 80 }))).toEqual({ ok: false, status: 503, latencyMs: 80 });
    expect(parseProbe(answer({ ok: false, status: null, latency_ms: null, error: 'timeout' }))).toEqual({ ok: false, status: null, latencyMs: null });
  });

  it('refuses what does not match the contract: no ok, a fractional status, a negative or non-number time', () => {
    expect(parseProbe(answer({ ok: undefined }))).toBeNull();
    expect(parseProbe(answer({ status: 200.5 }))).toBeNull();
    expect(parseProbe(answer({ status: 99 }))).toBeNull();
    expect(parseProbe(answer({ status: 600 }))).toBeNull();
    expect(parseProbe(answer({ status: 100, latency_ms: 0 }))).toEqual({ ok: true, status: 100, latencyMs: 0 });
    expect(parseProbe(answer({ status: 599 }))).toEqual({ ok: true, status: 599, latencyMs: 92 });
    expect(parseProbe(answer({ latency_ms: -1 }))).toBeNull();
    expect(parseProbe(answer({ latency_ms: '92' }))).toBeNull();
    expect(parseProbe(answer({ latency_ms: Number.NaN }))).toBeNull();
    expect(parseProbe(null)).toBeNull();
  });
});

describe('the http probe body', () => {
  const body: HttpProbeBody = { kind: 'http', config: { method: 'GET', path: '/api', expect: { status: '2xx' } }, env_id: ENV, run_from: 'fra', service_id: SERVICE };

  it('is a valid test request of the contract', () => {
    expect(() => { assertProbeBody(body); }).not.toThrow();
  });

  it('a path the contract refuses is never sent', () => {
    expect(() => { assertProbeBody({ ...body, config: { ...body.config, path: '//evil' } }); }).toThrow();
    expect(() => { assertProbeBody({ ...body, service_id: 'not-a-uuid' }); }).toThrow();
  });
});
