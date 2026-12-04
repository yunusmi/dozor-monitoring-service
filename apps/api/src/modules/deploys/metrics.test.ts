import { describe, expect, it } from 'vitest';
import type { Tenant } from './models.ts';
import { checkName, histogramPercentile, MAX_AGGREGATE_ROWS, MAX_CHECKS, readMetrics } from './metrics.ts';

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

/** A tenant whose statements are answered from a list of hourly buckets; every statement is kept. */
function fakeTenant(hourly: { bucket: Date; total: number; failed: number }[]) {
  const seen: { sql: string; values: readonly unknown[] }[] = [];
  const query = (sql: string, values: readonly unknown[] = []): Promise<Record<string, unknown>[]> => {
    seen.push({ sql, values });
    if (sql.includes('sum(r.total)')) {
      const [start, end] = [values[3] as Date, values[4] as Date];
      const inside = hourly.filter((h) => h.bucket >= start && h.bucket < end);
      return Promise.resolve([{ valid: String(inside.reduce((a, h) => a + h.total, 0)), failed: String(inside.reduce((a, h) => a + h.failed, 0)) }]);
    }
    if (sql.startsWith('SELECT id, kind')) return Promise.resolve([{ id: '0190a5b0-0000-7000-8000-0000000000c1', kind: 'tcp', url: null, host: 'db', port: '5432' }]);
    return Promise.resolve([]);
  };
  return { tenant: { orgId: 'org', query } as unknown as Tenant, seen };
}
const SERVICE = '0190a5b0-0000-7000-8000-0000000000b1';
const ENV = '0190a5b0-0000-7000-8000-0000000000e1';

describe('errors after a deploy', () => {
  it('count the hour of the deploy: a deploy at 10:05 more than 6 hours ago keeps the failures of 10:10-10:50', async () => {
    const { tenant } = fakeTenant([{ bucket: new Date('2026-12-04T10:00:00Z'), total: 50, failed: 10 }]);
    const answer = await readMetrics(tenant, { serviceId: SERVICE, envIds: [ENV], range: '24h', now: new Date('2026-12-04T20:00:00Z'), lastDeployAt: new Date('2026-12-04T10:05:00Z') });
    expect(answer.summary.err_pct_after_deploy).toBe(20);
  });

  it('no deploy, no number', async () => {
    const { tenant } = fakeTenant([{ bucket: new Date('2026-12-04T10:00:00Z'), total: 50, failed: 10 }]);
    const answer = await readMetrics(tenant, { serviceId: SERVICE, envIds: [ENV], range: '24h', now: new Date('2026-12-04T20:00:00Z'), lastDeployAt: null });
    expect(answer.summary.err_pct_after_deploy).toBeNull();
  });
});

describe('the hourly aggregate read for 7 days', () => {
  it('can hold every bucket of every check, and when it cannot it drops the oldest hours', async () => {
    expect(MAX_AGGREGATE_ROWS).toBeGreaterThanOrEqual(168 * MAX_CHECKS);
    const { tenant, seen } = fakeTenant([]);
    await readMetrics(tenant, { serviceId: SERVICE, envIds: [ENV], range: '7d', now: new Date('2026-12-04T20:00:00Z'), lastDeployAt: null });
    const read = seen.find((s) => s.sql.includes('r.latency_histogram'));
    expect(read?.sql).toContain('ORDER BY r.bucket DESC');
    expect(read?.sql).toContain(`LIMIT ${String(MAX_AGGREGATE_ROWS)}`);
  });
});
