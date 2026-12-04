import { describe, expect, it } from 'vitest';
import { checkName, histogramPercentile } from './metrics.ts';

/** `histogram(latency_ms, 0, 10000, 100)`: [below 0, 100 bins of 100 ms, at or above 10 s]. */
const hist = (bins: Record<number, number>, below = 0, above = 0): number[] => [below, ...Array.from({ length: 100 }, (_, i) => bins[i] ?? 0), above];

describe('histogramPercentile', () => {
  it('is linear inside the bin: 100 probes in the 200-300 ms bin put p50 in the middle of it', () => {
    expect(histogramPercentile(hist({ 2: 100 }), 0.5)).toBe(250);
    expect(histogramPercentile(hist({ 2: 100 }), 0.99)).toBe(299);
  });

  it('is monotonic over the percentiles and picks the right bin', () => {
    const h = hist({ 0: 50, 1: 40, 9: 10 });
    const [p50, p95, p99] = [0.5, 0.95, 0.99].map((q) => histogramPercentile(h, q));
    expect(p50).toBe(100);
    expect(p95).toBeGreaterThanOrEqual(900);
    expect(p99).toBeGreaterThanOrEqual(p95 ?? 0);
  });

  it('a probe beyond 10 s is 10 s, an empty or misshapen histogram is null (never zero)', () => {
    expect(histogramPercentile(hist({}, 0, 5), 0.5)).toBe(10_000);
    expect(histogramPercentile(hist({}), 0.5)).toBeNull();
    expect(histogramPercentile([1, 2, 3], 0.5)).toBeNull();
  });
});

describe('checkName', () => {
  it('is the kind and the target: host and port, or the address of a URL without credentials and query', () => {
    expect(checkName({ kind: 'tcp', url: null, host: 'gateway.internal', port: '443' })).toBe('tcp gateway.internal:443');
    expect(checkName({ kind: 'http', url: 'https://user:secret@api.example.com/health?token=abc', host: null, port: null })).toBe('http api.example.com/health');
    expect(checkName({ kind: 'http', url: 'https://api.example.com/', host: null, port: null })).toBe('http api.example.com');
    expect(checkName({ kind: 'heartbeat', url: null, host: null, port: null })).toBe('heartbeat');
  });

  it('keeps no control characters and stays short', () => {
    expect(checkName({ kind: 'dns', url: null, host: `a\nb${'x'.repeat(300)}`, port: null }).length).toBeLessThanOrEqual(110);
    expect(checkName({ kind: 'dns', url: null, host: 'a\nb', port: null })).toBe('dns a b');
  });
});
