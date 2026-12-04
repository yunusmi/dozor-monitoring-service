// Metrics of a service (K3) from the results of its checks (probes), not from the traffic of the service (Q-81 is open: the contract says
// so in `ServiceMetrics`). `rps` is probes per second, `err_pct` the percent of failed probes (no_data counts for neither), `routes` has
// one row per check. The results are read through the security_barrier views of T-023 (the hypertable has no RLS and no grant to
// dozor_app; each view keeps the rows of app.org_id itself); the checks come from `checks`, which has RLS, so its statements say
// `org_id = $1` again. No SQL metrics source exists: `sql_p95_ms` is null.
//
// What is read, so that no request scans raw rows beyond an hour:
//  - 1h: raw results of the last hour (exact percentiles; a service has a few hundred probes an hour per check), buckets of a minute
//    aligned to the start of the window. The previous hour for `rps_prev` and the errors after a deploy come from check_results_1m_of_org.
//  - 24h and 7d: check_results_1h_of_org (counts and the histogram of latency: 100 bins of 100 ms up to 10 s). check_results_1m_of_org has
//    no histogram, so it cannot give percentiles; percentiles are therefore approximate (linear inside a bin, 10 s at most). The first
//    bucket that starts before the window is left out and the last one counts over the part that has passed.
import type { z } from 'zod';
import type { MetricsRange, ServiceMetrics } from '@dozor/contracts/deploys';
import type { Tenant } from './models.ts';

type Answer = z.input<typeof ServiceMetrics>;
type Range = z.infer<typeof MetricsRange>;

/** The window of a range, and the width of a point: 60 of a minute (raw), 24 and 168 of an hour (aggregate). */
export const RANGES: Readonly<Record<Range, { readonly windowMs: number; readonly bucketS: number }>> = {
  '1h': { windowMs: 3_600_000, bucketS: 60 },
  '24h': { windowMs: 24 * 3_600_000, bucketS: 3600 },
  '7d': { windowMs: 7 * 24 * 3_600_000, bucketS: 3600 },
};
const MAX_ROUTES = 50;
export const MAX_CHECKS = 200;
/** Rows of the hourly aggregate read for one answer: every bucket of 7 days for every check. Newest first: a service in several environments that exceeds it loses the OLDEST hours, never the newest. */
export const MAX_AGGREGATE_ROWS = 168 * MAX_CHECKS;
/** timescale `histogram(latency_ms, 0, 10000, 100)`: below the minimum, 100 bins, at or above the maximum. */
const BINS = 100;
const BIN_MS = 100;
const HISTOGRAM_LENGTH = BINS + 2;
/** A deploy newer than this is measured on the minute aggregate, an older one on the hourly. */
const FRESH_DEPLOY_MS = 6 * 3_600_000;

const OWN = 'r.check_id IN (SELECT id FROM checks WHERE org_id = $2 AND service_id = $3)';

const num = (value: unknown): number | null => {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
};
const round = (value: number, digits = 1): number => Math.round(value * 10 ** digits) / 10 ** digits;
const ms = (value: unknown): number | null => {
  const n = num(value);
  return n === null ? null : round(n);
};
/** Percent of failed probes; null when there was none (a missing number is never a zero). */
const percent = (failed: number | null, valid: number | null): number | null =>
  failed === null || valid === null || valid === 0 ? null : Math.min(100, round((failed * 100) / valid, 2));
const rate = (valid: number | null, seconds: number): number | null => (valid === null || valid === 0 || seconds <= 0 ? null : round(valid / seconds, 3));
const ceilTo = (ms_: number, width: number): number => Math.ceil(ms_ / width) * width;
const floorTo = (ms_: number, width: number): number => Math.floor(ms_ / width) * width;

/** The q-th percentile (0..1) of a latency histogram, ms: linear inside the bin. Null when empty. */
export function histogramPercentile(histogram: readonly number[], q: number): number | null {
  if (histogram.length !== HISTOGRAM_LENGTH) return null;
  const total = histogram.reduce((a, b) => a + b, 0);
  if (total <= 0) return null;
  const target = q * total;
  let seen = 0;
  for (let i = 0; i < HISTOGRAM_LENGTH; i += 1) {
    const count = histogram[i] ?? 0;
    if (count > 0 && seen + count >= target) {
      if (i === 0) return 0;
      if (i === HISTOGRAM_LENGTH - 1) return BINS * BIN_MS;
      return round((i - 1 + (target - seen) / count) * BIN_MS);
    }
    seen += count;
  }
  return BINS * BIN_MS;
}

function histogramOf(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length !== HISTOGRAM_LENGTH) return null;
  const out = (value as unknown[]).map((item) => num(item));
  return out.every((n): n is number => n !== null) ? out : null;
}
const addTo = (into: number[], more: readonly number[]): void => {
  for (let i = 0; i < more.length; i += 1) into[i] = (into[i] ?? 0) + (more[i] ?? 0);
};

/** A readable name of a check from its kind and target (host, host:port, or the address of a URL without query or credentials). */
export function checkName(row: { readonly kind: string; readonly url: unknown; readonly host: unknown; readonly port: unknown }): string {
  let target = '';
  if (typeof row.url === 'string') {
    try {
      const url = new URL(row.url);
      target = `${url.host}${url.pathname === '/' ? '' : url.pathname}`;
    } catch {
      target = '';
    }
  }
  if (target === '' && typeof row.host === 'string') target = typeof row.port === 'string' || typeof row.port === 'number' ? `${row.host}:${String(row.port)}` : row.host;
  const name = [...`${row.kind} ${target}`.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim()].slice(0, 110).join('');
  return name;
}

export interface MetricsInput {
  readonly serviceId: string;
  /** The environments to read, never empty. */
  readonly envIds: readonly string[];
  readonly range: Range;
  readonly now: Date;
  /** The latest deploy of the service in these environments inside the window, if any. */
  readonly lastDeployAt: Date | null;
}

const NO_SUMMARY = { rps: null, rps_prev: null, p95_ms: null, err_pct: null, err_pct_after_deploy: null, sql_p95_ms: null } as const;

interface Counted {
  valid: number;
  failed: number;
}

export async function readMetrics(tenant: Tenant, input: MetricsInput): Promise<Answer> {
  const own = await tenant.query(
    `SELECT id, kind, config->>'url' AS url, config->>'host' AS host, config->>'port' AS port FROM checks WHERE org_id = $1 AND service_id = $2 ORDER BY id LIMIT ${String(MAX_CHECKS)}`,
    [tenant.orgId, input.serviceId],
  );
  if (own.length === 0) return { source: null, points: [], summary: { ...NO_SUMMARY }, routes: [] };
  const names = new Map<string, string>();
  const used = new Map<string, number>();
  for (const row of own) {
    const id = row['id'];
    if (typeof id !== 'string') continue;
    const base = checkName({ kind: String(row['kind']), url: row['url'], host: row['host'], port: row['port'] });
    const seen = (used.get(base) ?? 0) + 1;
    used.set(base, seen);
    names.set(id, seen === 1 ? base : `${base} #${String(seen)}`);
  }
  const { windowMs } = RANGES[input.range];
  const to = input.now;
  const from = new Date(to.getTime() - windowMs);
  const part = input.range === '1h' ? await readRaw(tenant, input, from, to, names) : await readAggregated(tenant, input, from, to, names);
  const previous = await countsBetween(tenant, input, input.range === '1h' ? 'check_results_1m_of_org' : 'check_results_1h_of_org', input.range === '1h' ? 60 : 3600, new Date(from.getTime() - windowMs), from);
  const after = await afterDeploy(tenant, input, to);
  return {
    source: { kind: 'checks', metrics: ['latency_p50', 'latency_p95', 'latency_p99', 'failed_probes_pct'] },
    points: part.points,
    summary: { ...part.summary, rps_prev: rate(previous.valid, previous.seconds), err_pct_after_deploy: after, sql_p95_ms: null },
    routes: part.routes.sort((a, b) => (b.err_pct ?? -1) - (a.err_pct ?? -1) || (b.p95_ms ?? -1) - (a.p95_ms ?? -1) || (a.route < b.route ? -1 : 1)).slice(0, MAX_ROUTES),
  };
}

type Part = Pick<Answer, 'points' | 'routes'> & { summary: Omit<Answer['summary'], 'rps_prev' | 'err_pct_after_deploy' | 'sql_p95_ms'> };

function args(tenant: Tenant, input: MetricsInput, ...rest: unknown[]): unknown[] {
  return [[...input.envIds], tenant.orgId, input.serviceId, ...rest];
}

/** One hour of raw results: exact percentiles per minute, per check and over the hour. */
async function readRaw(tenant: Tenant, input: MetricsInput, from: Date, to: Date, names: ReadonlyMap<string, string>): Promise<Part> {
  const where = `r.env_id = ANY ($1::uuid[]) AND ${OWN} AND r.time >= $4 AND r.time < $5`;
  const { bucketS } = RANGES['1h'];
  const buckets = await tenant.query(
    `SELECT time_bucket(make_interval(secs => $6), r.time, $4::timestamptz) AS at,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY r.latency_ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY r.latency_ms) AS p95,
            percentile_cont(0.99) WITHIN GROUP (ORDER BY r.latency_ms) AS p99,
            (count(*) FILTER (WHERE r.outcome <> 'no_data'))::int AS valid, (count(*) FILTER (WHERE r.outcome = 'fail'))::int AS failed
       FROM check_results_of_org AS r WHERE ${where} GROUP BY 1 ORDER BY 1 LIMIT 200`,
    args(tenant, input, from, to, bucketS),
  );
  const points: Answer['points'] = [];
  for (const row of buckets) {
    const at = row['at'];
    if (!(at instanceof Date)) continue;
    // The last bucket counts over the part of it that has passed.
    const seconds = Math.min(bucketS, (to.getTime() - at.getTime()) / 1000);
    const [p50, p95, p99, err, rps] = [ms(row['p50']), ms(row['p95']), ms(row['p99']), percent(num(row['failed']), num(row['valid'])), rate(num(row['valid']), seconds)];
    // A bucket whose probes all failed without a latency has no latency to draw: it is left out, never drawn as zero.
    if (p50 === null || p95 === null || p99 === null || err === null || rps === null) continue;
    points.push({ at: at.toISOString(), p50_ms: p50, p95_ms: p95, p99_ms: Math.max(p99, p95), rps, err_pct: err });
  }
  const [total] = await tenant.query(
    `SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY r.latency_ms) AS p95, (count(*) FILTER (WHERE r.outcome <> 'no_data'))::int AS valid,
            (count(*) FILTER (WHERE r.outcome = 'fail'))::int AS failed FROM check_results_of_org AS r WHERE ${where}`,
    args(tenant, input, from, to),
  );
  const groups = await tenant.query(
    `SELECT r.check_id AS id, percentile_cont(0.95) WITHIN GROUP (ORDER BY r.latency_ms) AS p95, (count(*) FILTER (WHERE r.outcome <> 'no_data'))::int AS valid,
            (count(*) FILTER (WHERE r.outcome = 'fail'))::int AS failed FROM check_results_of_org AS r WHERE ${where} GROUP BY r.check_id ORDER BY r.check_id LIMIT ${String(MAX_CHECKS)}`,
    args(tenant, input, from, to),
  );
  const seconds = RANGES['1h'].windowMs / 1000;
  const routes: Answer['routes'] = [];
  for (const row of groups) {
    const name = typeof row['id'] === 'string' ? names.get(row['id']) : undefined;
    const rps = rate(num(row['valid']), seconds);
    if (name !== undefined && rps !== null) routes.push({ route: name, rps, p95_ms: ms(row['p95']), err_pct: percent(num(row['failed']), num(row['valid'])) });
  }
  return { points, routes, summary: { rps: rate(num(total?.['valid']), seconds), p95_ms: ms(total?.['p95']), err_pct: percent(num(total?.['failed']), num(total?.['valid'])) } };
}

interface Sum extends Counted {
  histogram: number[];
}
const freshSum = (): Sum => ({ valid: 0, failed: 0, histogram: new Array<number>(HISTOGRAM_LENGTH).fill(0) });
function accumulate<K>(map: Map<K, Sum>, key: K, valid: number, failed: number, histogram: readonly number[] | null): void {
  let sum = map.get(key);
  if (sum === undefined) {
    sum = freshSum();
    map.set(key, sum);
  }
  sum.valid += valid;
  sum.failed += failed;
  if (histogram !== null) addTo(sum.histogram, histogram);
}

/** 24h and 7d from the hourly aggregate: counts and the histogram of latency; no raw row is read. */
async function readAggregated(tenant: Tenant, input: MetricsInput, from: Date, to: Date, names: ReadonlyMap<string, string>): Promise<Part> {
  const widthMs = RANGES[input.range].bucketS * 1000;
  // The bucket that starts before the window has hours that are not in it: it is left out.
  const start = new Date(ceilTo(from.getTime(), widthMs));
  const rows = await tenant.query(
    `SELECT r.bucket AS at, r.check_id AS id, r.total, r.failed, r.no_data, r.latency_histogram AS histogram
       FROM check_results_1h_of_org AS r WHERE r.env_id = ANY ($1::uuid[]) AND ${OWN} AND r.bucket >= $4 AND r.bucket < $5
      ORDER BY r.bucket DESC, r.check_id LIMIT ${String(MAX_AGGREGATE_ROWS)}`,
    args(tenant, input, start, to),
  );
  const byBucket = new Map<number, Sum>();
  const byCheck = new Map<string, Sum>();
  const all = new Map<'all', Sum>();
  for (const row of rows) {
    const at = row['at'];
    const [total, failed, noData, id] = [num(row['total']), num(row['failed']), num(row['no_data']), row['id']];
    if (!(at instanceof Date) || total === null || failed === null || noData === null || typeof id !== 'string') continue;
    const histogram = histogramOf(row['histogram']);
    const valid = Math.max(0, total - noData);
    accumulate(byBucket, at.getTime(), valid, failed, histogram);
    accumulate(byCheck, id, valid, failed, histogram);
    accumulate(all, 'all', valid, failed, histogram);
  }
  // The last bucket counts over the part of it that has passed.
  const covered = (at: number): number => Math.min(widthMs, to.getTime() - at) / 1000;
  const points: Answer['points'] = [];
  for (const [at, sum] of [...byBucket].sort((a, b) => a[0] - b[0])) {
    const [p50, p95, p99] = [0.5, 0.95, 0.99].map((q) => histogramPercentile(sum.histogram, q));
    const [err, rps] = [percent(sum.failed, sum.valid), rate(sum.valid, covered(at))];
    if (p50 == null || p95 == null || p99 == null || err === null || rps === null) continue;
    points.push({ at: new Date(at).toISOString(), p50_ms: p50, p95_ms: p95, p99_ms: p99, rps, err_pct: err });
  }
  const seconds = [...byBucket.keys()].reduce((acc, at) => acc + covered(at), 0);
  const routes: Answer['routes'] = [];
  for (const [id, sum] of byCheck) {
    const name = names.get(id);
    const rps = rate(sum.valid, seconds);
    if (name !== undefined && rps !== null) routes.push({ route: name, rps, p95_ms: histogramPercentile(sum.histogram, 0.95), err_pct: percent(sum.failed, sum.valid) });
  }
  const total = all.get('all');
  return {
    points,
    routes,
    summary: { rps: rate(total?.valid ?? null, seconds), p95_ms: total === undefined ? null : histogramPercentile(total.histogram, 0.95), err_pct: total === undefined ? null : percent(total.failed, total.valid) },
  };
}

/** Counts of the whole buckets of a view inside [a, b), and the seconds they cover. A window of a fixed length rounds its start up (no partial bucket); "since a deploy" rounds down so that nothing right after the deploy is lost. */
async function countsBetween(tenant: Tenant, input: MetricsInput, view: 'check_results_1m_of_org' | 'check_results_1h_of_org', widthS: number, a: Date, b: Date, startRounding: 'up' | 'down' = 'up'): Promise<{ valid: number | null; failed: number | null; seconds: number }> {
  const [start, end] = [(startRounding === 'up' ? ceilTo : floorTo)(a.getTime(), widthS * 1000), floorTo(b.getTime(), widthS * 1000)];
  if (end <= start) return { valid: null, failed: null, seconds: 0 };
  const [row] = await tenant.query(
    `SELECT (coalesce(sum(r.total), 0) - coalesce(sum(r.no_data), 0))::bigint AS valid, coalesce(sum(r.failed), 0)::bigint AS failed
       FROM ${view} AS r WHERE r.env_id = ANY ($1::uuid[]) AND ${OWN} AND r.bucket >= $4 AND r.bucket < $5`,
    args(tenant, input, new Date(start), new Date(end)),
  );
  return { valid: num(row?.['valid']), failed: num(row?.['failed']), seconds: (end - start) / 1000 };
}

/** The percent of failed probes since the last deploy (minute aggregate for a fresh one, hourly otherwise); null without a deploy or probes. */
async function afterDeploy(tenant: Tenant, input: MetricsInput, to: Date): Promise<number | null> {
  if (input.lastDeployAt === null) return null;
  const fresh = to.getTime() - input.lastDeployAt.getTime() <= FRESH_DEPLOY_MS;
  const counted = await countsBetween(tenant, input, fresh ? 'check_results_1m_of_org' : 'check_results_1h_of_org', fresh ? 60 : 3600, input.lastDeployAt, new Date(to.getTime() + (fresh ? 60 : 3600) * 1000), 'down');
  return percent(counted.failed, counted.valid);
}
