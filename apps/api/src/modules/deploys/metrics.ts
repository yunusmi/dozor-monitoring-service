// Metrics of a service (K3) from the results of its checks. The results are read through the security_barrier view check_results_of_org
// (T-023: the hypertable has no RLS and no grant to dozor_app; the view keeps the rows of app.org_id itself), the checks of the service
// through checks, which has RLS: its statement says `org_id = $1` again. A result is a probe of a check, so "rps" is probes per second,
// the latencies are those of the probes, and "err_pct" is the share of failed probes (no_data is neither). No SQL metrics source exists:
// `sql_p95_ms` is null.
import type { z } from 'zod';
import type { MetricsRange, ServiceMetrics } from '@dozor/contracts/deploys';
import type { Tenant } from './models.ts';

type Answer = z.input<typeof ServiceMetrics>;

/** The bucket of a range: 60 points of a minute, 96 of a quarter of an hour, 168 of an hour (the contract allows 200). */
export const RANGES: Readonly<Record<z.infer<typeof MetricsRange>, { readonly windowMs: number; readonly bucketS: number }>> = {
  '1h': { windowMs: 3_600_000, bucketS: 60 },
  '24h': { windowMs: 24 * 3_600_000, bucketS: 900 },
  '7d': { windowMs: 7 * 24 * 3_600_000, bucketS: 3600 },
};
const MAX_ROUTES = 50;
const MAX_CHECK_GROUPS = 500;

const OWN_CHECKS = 'r.check_id IN (SELECT id FROM checks WHERE org_id = $2 AND service_id = $3)';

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
const percent = (failed: unknown, total: unknown): number | null => {
  const [f, t] = [num(failed), num(total)];
  return f === null || t === null || t === 0 ? null : Math.min(100, round((f * 100) / t, 2));
};
const rate = (total: unknown, seconds: number): number | null => {
  const t = num(total);
  return t === null || t === 0 ? null : round(t / seconds, 3);
};

export interface MetricsInput {
  readonly serviceId: string;
  /** The environments to read, never empty. */
  readonly envIds: readonly string[];
  readonly range: z.infer<typeof MetricsRange>;
  readonly now: Date;
  /** The latest deploy of the service in these environments inside the window, if any. */
  readonly lastDeployAt: Date | null;
}

export async function readMetrics(tenant: Tenant, input: MetricsInput): Promise<Answer> {
  const { windowMs, bucketS } = RANGES[input.range];
  const to = input.now;
  const from = new Date(to.getTime() - windowMs);
  const before = new Date(from.getTime() - windowMs);
  const seconds = windowMs / 1000;
  const base = (...rest: unknown[]): unknown[] => [[...input.envIds], tenant.orgId, input.serviceId, ...rest];
  const where = `r.env_id = ANY ($1::uuid[]) AND ${OWN_CHECKS}`;

  // One statement at a time: the statements share the transaction of the request.
  const own = await tenant.query('SELECT count(*)::int AS n FROM checks WHERE org_id = $1 AND service_id = $2', [tenant.orgId, input.serviceId]);
  if (num(own[0]?.['n']) === 0) return { source: null, points: [], summary: { rps: null, rps_prev: null, p95_ms: null, err_pct: null, err_pct_after_deploy: null, sql_p95_ms: null }, routes: [] };

  const buckets = await tenant.query(
    `SELECT time_bucket(make_interval(secs => $4), r.time) AS at,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY r.latency_ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY r.latency_ms) AS p95,
            percentile_cont(0.99) WITHIN GROUP (ORDER BY r.latency_ms) AS p99,
            (count(*) FILTER (WHERE r.outcome <> 'no_data'))::int AS total, (count(*) FILTER (WHERE r.outcome = 'fail'))::int AS failed
       FROM check_results_of_org AS r WHERE ${where} AND r.time >= $5 AND r.time < $6 GROUP BY 1 ORDER BY 1 LIMIT 200`,
    base(bucketS, from, to),
  );
  const points: Answer['points'] = [];
  for (const row of buckets) {
    const [p50, p95, p99, err, rps] = [ms(row['p50']), ms(row['p95']), ms(row['p99']), percent(row['failed'], row['total']), rate(row['total'], bucketS)];
    const at = row['at'];
    // A bucket whose probes all failed without a latency has no latency to draw: it is left out, never drawn as zero.
    if (!(at instanceof Date) || p50 === null || p95 === null || p99 === null || err === null || rps === null) continue;
    points.push({ at: at.toISOString(), p50_ms: p50, p95_ms: p95, p99_ms: Math.max(p99, p95), rps, err_pct: err });
  }

  const [now] = await tenant.query(
    `SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY r.latency_ms) AS p95, (count(*) FILTER (WHERE r.outcome <> 'no_data'))::int AS total,
            (count(*) FILTER (WHERE r.outcome = 'fail'))::int AS failed
       FROM check_results_of_org AS r WHERE ${where} AND r.time >= $4 AND r.time < $5`,
    base(from, to),
  );
  const [prev] = await tenant.query(
    `SELECT (count(*) FILTER (WHERE r.outcome <> 'no_data'))::int AS total FROM check_results_of_org AS r WHERE ${where} AND r.time >= $4 AND r.time < $5`,
    base(before, from),
  );
  let afterDeploy: number | null = null;
  if (input.lastDeployAt !== null) {
    const [row] = await tenant.query(
      `SELECT (count(*) FILTER (WHERE r.outcome <> 'no_data'))::int AS total, (count(*) FILTER (WHERE r.outcome = 'fail'))::int AS failed
         FROM check_results_of_org AS r WHERE ${where} AND r.time >= $4 AND r.time < $5`,
      base(input.lastDeployAt, to),
    );
    afterDeploy = percent(row?.['failed'], row?.['total']);
  }

  const groups = await tenant.query(
    `SELECT c.id, c.kind, percentile_cont(0.95) WITHIN GROUP (ORDER BY r.latency_ms) AS p95, (count(*) FILTER (WHERE r.outcome <> 'no_data'))::int AS total,
            (count(*) FILTER (WHERE r.outcome = 'fail'))::int AS failed
       FROM check_results_of_org AS r JOIN checks AS c ON c.org_id = $2 AND c.id = r.check_id AND c.service_id = $3
      WHERE r.env_id = ANY ($1::uuid[]) AND r.time >= $4 AND r.time < $5 GROUP BY c.id, c.kind ORDER BY c.id LIMIT ${String(MAX_CHECK_GROUPS)}`,
    base(from, to),
  );
  const routes: Answer['routes'] = [];
  for (const row of groups) {
    const [id, kind, rps] = [row['id'], row['kind'], rate(row['total'], seconds)];
    if (typeof id !== 'string' || typeof kind !== 'string' || rps === null) continue;
    routes.push({ route: `${kind} ${id.slice(0, 8)}`, rps, p95_ms: ms(row['p95']), err_pct: percent(row['failed'], row['total']) });
  }
  // Slow and failing first; a missing number sorts last.
  routes.sort((a, b) => (b.err_pct ?? -1) - (a.err_pct ?? -1) || (b.p95_ms ?? -1) - (a.p95_ms ?? -1) || (a.route < b.route ? -1 : 1));

  return {
    source: { kind: 'checks', metrics: ['latency_p50', 'latency_p95', 'latency_p99', 'error_rate'] },
    points,
    summary: { rps: rate(now?.['total'], seconds), rps_prev: rate(prev?.['total'], seconds), p95_ms: ms(now?.['p95']), err_pct: percent(now?.['failed'], now?.['total']), err_pct_after_deploy: afterDeploy, sql_p95_ms: null },
    routes: routes.slice(0, MAX_ROUTES),
  };
}
