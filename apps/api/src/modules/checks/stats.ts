// `stats {p95_ms, recent}` of the rows of GET /services/{id}/checks (S3, G1; T-413). One statement over the hourly aggregate for every
// check of the list, each in the environments its row is shown in; nothing per check. The rules are those of GET /overview
// (services/overview.ts): the same 24-hour window, the same adding up of hours and the same p95 (null latencies are not in the
// histogram, T-323; no_data is not a result with data, T-183).
import { MAX_CHECK_RECENT } from '@dozor/contracts/checks';
import { FoundationError } from '../../app/index.ts';
import { countOf } from '../services/history.ts';
import { addHour, emptyHours, p95Of, RECENT_WINDOW_MS, recentSince, type RecentHours } from '../services/overview.ts';
import type { Tenant } from './store.ts';

/** One bar of `recent` per bucket of the hourly aggregate (check_results_1h). */
export const RECENT_BUCKET_MS = 60 * 60 * 1000;
/** At most this many bars: the hours of the window (the bucket that starts exactly at its beginning is the 25th and is dropped). */
export const RECENT_BARS = Math.min(MAX_CHECK_RECENT, RECENT_WINDOW_MS / RECENT_BUCKET_MS);

export type Bar = 'up' | 'down';

export interface CheckStats {
  readonly p95_ms: number | null;
  /** Oldest first. */
  readonly recent: readonly Bar[];
}

/** A check of the list and the environments its row is shown in (already inside the caller's view and the asked `env`). */
export interface ShownCheck {
  readonly checkId: string;
  readonly envIds: readonly string[];
}

interface HourCount {
  data: number;
  failed: number;
}

/** The hours of one check: per bucket start (ms) the results with data and the failed ones, over its environments shown. */
interface CheckHours {
  readonly latency: RecentHours;
  readonly hours: Map<number, HourCount>;
}

/**
 * `down`: the hour had a failure; `up`: it had results with data and none failed; an hour with only no_data or without results
 * is left out (it says nothing about the target). Oldest first, the last RECENT_BARS.
 */
export function barsOf(hours: ReadonlyMap<number, { readonly data: number; readonly failed: number }>): Bar[] {
  const bars: Bar[] = [];
  for (const [, hour] of [...hours].sort(([a], [b]) => a - b)) {
    if (hour.failed > 0) bars.push('down');
    else if (hour.data > 0) bars.push('up');
  }
  return bars.slice(-RECENT_BARS);
}

function bucketOf(value: unknown): number {
  const time = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time)) throw new FoundationError('check stats: a bucket is not a time');
  return time;
}

/** Folds rows of the hourly aggregate (`check_id`, `bucket`, `total`, `failed`, `no_data`, `latency_*`) into the stats of each check. */
export function statsOf(rows: readonly Readonly<Record<string, unknown>>[]): Map<string, CheckStats> {
  const byCheck = new Map<string, CheckHours>();
  for (const row of rows) {
    const id = row['check_id'];
    if (typeof id !== 'string') throw new FoundationError('check stats: a check id is not text');
    const entry: CheckHours = byCheck.get(id) ?? { latency: emptyHours(), hours: new Map<number, HourCount>() };
    addHour(entry.latency, row);
    const bucket = bucketOf(row['bucket']);
    const hour: HourCount = entry.hours.get(bucket) ?? { data: 0, failed: 0 };
    const total = countOf(row['total']);
    const noData = countOf(row['no_data']);
    const failed = countOf(row['failed']);
    if (noData > total || failed > total - noData) throw new FoundationError('check stats: the counts of an hour do not add up');
    hour.data += total - noData;
    hour.failed += failed;
    entry.hours.set(bucket, hour);
    byCheck.set(id, entry);
  }
  const out = new Map<string, CheckStats>();
  for (const [id, entry] of byCheck) out.set(id, { p95_ms: p95Of(entry.latency), recent: barsOf(entry.hours) });
  return out;
}

/** The stats of every check shown; a check without any hour in its environments shown gets `{p95_ms: null, recent: []}`. */
export async function readCheckStats(tenant: Tenant, shown: readonly ShownCheck[], now: Date): Promise<Map<string, CheckStats>> {
  const pairs = shown.flatMap((c) => c.envIds.map((envId) => [c.checkId, envId] as const));
  const out = new Map<string, CheckStats>();
  if (pairs.length > 0) {
    // The pairs keep a check to the environments of its row; the two lists of ids let the planner use the indexes of the aggregate.
    const rows = await tenant.query(
      `SELECT h.check_id::text AS check_id, h.bucket, h.total, h.failed, h.no_data, h.latency_max, h.latency_histogram
         FROM public.check_results_1h_of_org AS h
        WHERE h.org_id = $1 AND h.bucket >= $2 AND h.check_id = ANY ($3::uuid[]) AND h.env_id = ANY ($4::uuid[])
          AND (h.check_id, h.env_id) IN (SELECT * FROM unnest($5::uuid[], $6::uuid[]))`,
      [
        tenant.orgId,
        recentSince(now),
        [...new Set(pairs.map(([c]) => c))],
        [...new Set(pairs.map(([, e]) => e))],
        pairs.map(([c]) => c),
        pairs.map(([, e]) => e),
      ],
    );
    for (const [id, stats] of statsOf(rows)) out.set(id, stats);
  }
  for (const c of shown) if (!out.has(c.checkId)) out.set(c.checkId, { p95_ms: null, recent: [] });
  return out;
}
