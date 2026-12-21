// T-413: `stats {p95_ms, recent}` of the rows of the checks list, without a database.
import { CheckStats, MAX_CHECK_RECENT } from '@dozor/contracts/checks';
import { describe, expect, it } from 'vitest';
import { FoundationError } from '../../app/index.ts';
import { RECENT_WINDOW_MS } from '../services/overview.ts';
import { barsOf, readCheckStats, RECENT_BARS, RECENT_BUCKET_MS, statsOf } from './stats.ts';
import type { Tenant } from './store.ts';

const ORG = '0190a000-0000-7000-8000-000000000001';
const C1 = '0190a000-0000-7000-8000-0000000000c1';
const C2 = '0190a000-0000-7000-8000-0000000000c2';
const E1 = '0190a000-0000-7000-8000-0000000000e1';
const E2 = '0190a000-0000-7000-8000-0000000000e2';
const NOW = new Date('2026-12-22T10:30:00Z');
const HOUR = RECENT_BUCKET_MS;
const at = (hoursAgo: number): Date => new Date(Date.UTC(2026, 11, 22, 10) - hoursAgo * HOUR);

/** One row of check_results_1h_of_org; `histogram`: 102 cells (below 0, 100 cells of 100 ms, 10 s and above). */
function hour(checkId: string, bucket: Date, total: number, failed: number, noData: number, latencies: readonly number[] = []): Record<string, unknown> {
  const histogram = latencies.length === 0 ? null : Array.from({ length: 102 }, () => 0);
  for (const ms of latencies) if (histogram !== null) histogram[Math.min(101, Math.floor(ms / 100) + 1)] = (histogram[Math.min(101, Math.floor(ms / 100) + 1)] ?? 0) + 1;
  return { check_id: checkId, bucket, total: String(total), failed: String(failed), no_data: String(noData), latency_max: latencies.length === 0 ? null : Math.max(...latencies), latency_histogram: histogram };
}

function fakeTenant(rows: readonly Record<string, unknown>[]): { tenant: Tenant; calls: { sql: string; values: readonly unknown[] }[] } {
  const calls: { sql: string; values: readonly unknown[] }[] = [];
  const tenant = {
    orgId: ORG,
    query: (sql: string, values: readonly unknown[] = []) => {
      calls.push({ sql, values });
      return Promise.resolve(rows);
    },
    get models(): never {
      throw new Error('the stats read no model');
    },
  } as unknown as Tenant;
  return { tenant, calls };
}

describe('constants', () => {
  it('one bar per hour of the 24-hour window of the overview, within the contract', () => {
    expect(RECENT_WINDOW_MS).toBe(24 * HOUR);
    expect(RECENT_BUCKET_MS).toBe(60 * 60 * 1000);
    expect(RECENT_BARS).toBe(24);
    expect(RECENT_BARS).toBeLessThanOrEqual(MAX_CHECK_RECENT);
  });
});

describe('barsOf', () => {
  it('oldest first; a failure makes the hour down, data without failures up; only no_data or nothing is left out', () => {
    const hours = new Map([
      [at(1).getTime(), { data: 5, failed: 1 }],
      [at(3).getTime(), { data: 4, failed: 0 }],
      [at(2).getTime(), { data: 0, failed: 0 }],
      [at(0).getTime(), { data: 2, failed: 0 }],
    ]);
    expect(barsOf(hours)).toEqual(['up', 'down', 'up']);
  });

  it('exactly one failure is down; exactly one result with data is up', () => {
    expect(barsOf(new Map([[1, { data: 1, failed: 1 }]]))).toEqual(['down']);
    expect(barsOf(new Map([[1, { data: 1, failed: 0 }]]))).toEqual(['up']);
  });

  it('keeps the newest RECENT_BARS when the window holds more buckets (25 at an exact hour)', () => {
    const hours = new Map(Array.from({ length: 25 }, (_, i) => [at(i).getTime(), { data: 1, failed: i === 24 ? 1 : 0 }] as const));
    const bars = barsOf(hours);
    expect(bars).toHaveLength(24);
    // the oldest (down) is the one dropped
    expect(bars.every((b) => b === 'up')).toBe(true);
  });

  it('nothing: no bars', () => {
    expect(barsOf(new Map())).toEqual([]);
  });
});

describe('statsOf', () => {
  it('adds the environments of one hour together: a failure in one of them makes the hour down', () => {
    const stats = statsOf([hour(C1, at(1), 10, 0, 0, [100]), hour(C1, at(1), 10, 2, 0, [200]), hour(C1, at(0), 3, 0, 0, [150])]);
    expect(stats.get(C1)?.recent).toEqual(['down', 'up']);
  });

  it('p95 from the histograms of every hour, capped by the slowest answer; an hour of timeouts only (no histogram) adds no latency', () => {
    const latencies = Array.from({ length: 20 }, (_, i) => 10 + i);
    const stats = statsOf([hour(C1, at(2), 20, 0, 0, latencies), hour(C1, at(1), 30, 30, 0)]);
    expect(stats.get(C1)).toEqual({ p95_ms: 29, recent: ['up', 'down'] });
  });

  it('only no_data: no bar and no p95 (T-183: an agent offline says nothing about the target)', () => {
    expect(statsOf([hour(C1, at(1), 6, 0, 6)]).get(C1)).toEqual({ p95_ms: null, recent: [] });
  });

  it('every check apart; the answer matches the contract', () => {
    const stats = statsOf([hour(C1, at(1), 2, 0, 0, [5000, 5000]), hour(C2, at(1), 2, 2, 0)]);
    expect(stats.get(C1)).toEqual({ p95_ms: 5000, recent: ['up'] });
    expect(stats.get(C2)).toEqual({ p95_ms: null, recent: ['down'] });
    for (const s of stats.values()) expect(CheckStats.safeParse(s).success).toBe(true);
  });

  it('broken rows fail closed: a bucket that is no time, counts that are no counts or do not add up, a check id that is no text', () => {
    const broken: Record<string, unknown>[] = [
      { ...hour(C1, at(1), 1, 0, 0), bucket: 'yesterday' },
      { ...hour(C1, at(1), 1, 0, 0), bucket: null },
      { ...hour(C1, at(1), 1, 0, 0), total: 'NaN' },
      { ...hour(C1, at(1), 1, 0, 0), failed: -1 },
      { ...hour(C1, at(1), 1, 0, 0), no_data: 1.5 },
      hour(C1, at(1), 1, 0, 2),
      hour(C1, at(1), 3, 3, 1),
      { ...hour(C1, at(1), 1, 0, 0), check_id: 7 },
    ];
    for (const row of broken) expect(() => statsOf([row]), JSON.stringify(row)).toThrow(FoundationError);
  });
});

describe('readCheckStats', () => {
  it('one statement for every check of the list, each kept to the environments of its row; the window starts 24 hours ago', async () => {
    const { tenant, calls } = fakeTenant([hour(C1, at(1), 4, 1, 0, [120])]);
    const stats = await readCheckStats(tenant, [{ checkId: C1, envIds: [E1, E2] }, { checkId: C2, envIds: [E2] }], NOW);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.sql).toContain('check_results_1h_of_org');
    expect(call?.values).toEqual([ORG, new Date(NOW.getTime() - 24 * HOUR), [C1, C2], [E1, E2], [C1, C1, C2], [E1, E2, E2]]);
    expect(stats.get(C1)).toEqual({ p95_ms: 120, recent: ['down'] });
    // a check without any hour still gets stats: "no data", never left to look like up
    expect(stats.get(C2)).toEqual({ p95_ms: null, recent: [] });
  });

  it('still one statement for 300 checks', async () => {
    const { tenant, calls } = fakeTenant([]);
    const shown = Array.from({ length: 300 }, (_, i) => ({ checkId: `0190a000-0000-7000-8000-${String(i).padStart(12, '0')}`, envIds: [E1] }));
    const stats = await readCheckStats(tenant, shown, NOW);
    expect(calls).toHaveLength(1);
    expect(stats.size).toBe(300);
  });

  it('no check, or checks shown in no environment: no statement', async () => {
    const { tenant, calls } = fakeTenant([]);
    expect((await readCheckStats(tenant, [], NOW)).size).toBe(0);
    expect((await readCheckStats(tenant, [{ checkId: C1, envIds: [] }], NOW)).get(C1)).toEqual({ p95_ms: null, recent: [] });
    expect(calls).toHaveLength(0);
  });
});
