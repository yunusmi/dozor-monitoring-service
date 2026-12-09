// Reading and writing SLOs and the counts of their SLI. The tables of T-023 (slos, the results hypertable and its aggregates) have no
// model in ApiModels yet, so those are raw statements in the scope of the request (sql-guard of @dozor/database); the tables of core
// (services, checks, environments) go through their models. Every statement runs in the transaction of the request with app.org_id.
// slos is a table with RLS, and its statements say `org_id = $1` again. The results are read through the security_barrier views
// check_results_of_org, check_results_1m_of_org and check_results_1h_of_org of T-023 (the hypertable and its aggregates have no RLS and
// no grant to dozor_app): each view itself keeps only the rows of app.org_id, so the statements on them carry no org_id predicate.
import { Op, type TenantScope } from '@dozor/database/client';
import type { ApiModels, Cursor } from '../../app/index.ts';
import type { BucketCounts, BudgetWindows, Counts } from './budget.ts';

export type Tenant = TenantScope<ApiModels>;

export interface SloFields {
  readonly name: string;
  readonly serviceIds: readonly string[];
  /** The SLI as the contract has it (`kind`, `check_ids`, `route?`, `threshold_ms?`), stored as jsonb. */
  readonly sli: Readonly<Record<string, unknown>>;
  /** numeric(6,3) text, "99.500". */
  readonly target: string;
  readonly windowDays: number;
}

export interface StoredSlo extends SloFields {
  readonly id: string;
  readonly createdAt: Date;
}

export interface CheckRef {
  readonly id: string;
  readonly serviceId: string;
  /** null: those of its service. */
  readonly envIds: readonly string[] | null;
}

/** Results of which environments count: every one (null), or per check only these. */
export type EnvFilter = ReadonlyMap<string, readonly string[]> | null;

export interface SliQuery {
  readonly kind: 'availability' | 'latency';
  readonly checkIds: readonly string[];
  readonly envs: EnvFilter;
  /**
   * Archived environments (Q-65): their results never count, whatever `envs` says. An unlimited member (`envs` null) would otherwise
   * count every environment of the check.
   */
  readonly skipEnvIds: readonly string[];
  /** Latency only. */
  readonly thresholdMs: number | null;
}

export interface SloStore {
  /** Newest first by (created_at, id); `limit` rows at most. */
  page(t: Tenant, after: Cursor | undefined, limit: number): Promise<StoredSlo[]>;
  find(t: Tenant, id: string, forUpdate: boolean): Promise<StoredSlo | null>;
  insert(t: Tenant, id: string, fields: SloFields): Promise<StoredSlo>;
  update(t: Tenant, id: string, fields: SloFields): Promise<StoredSlo>;
  /** The ids among `ids` that are services of the company. */
  existingServices(t: Tenant, ids: readonly string[]): Promise<string[]>;
  checks(t: Tenant, ids: readonly string[]): Promise<CheckRef[]>;
  /** The environments of the company that are not archived. */
  companyEnvIds(t: Tenant): Promise<string[]>;
  /** The archived environments of the company. */
  archivedEnvIds(t: Tenant): Promise<string[]>;
  /** Environments of each service (disabled ones too); a service without any is missing from the map. */
  serviceEnvIds(t: Tenant, serviceIds: readonly string[]): Promise<Map<string, string[]>>;
  /**
   * Counts and observed minutes of the SLI in each bucket [edges[i], edges[i + 1]) of the SLO window, in order. `edges` start at
   * `w.fromMs`, are whole hours up to `w.hourlyToMs` and may end with `w.toMs` (the hour in progress).
   */
  windowCounts(t: Tenant, q: SliQuery, w: BudgetWindows, edges: readonly number[]): Promise<BucketCounts[]>;
  /** Counts of the SLI over each look-back window of `windowsMs` (at most 7 days) that ends at `toMs`, in that order. */
  burnCounts(t: Tenant, q: SliQuery, toMs: number, windowsMs: readonly number[]): Promise<Counts[]>;
}

const SLO_COLUMNS = 'id, name, to_jsonb(service_ids) AS service_ids, sli, target::text AS target, window_days, created_at';

class StoredDataError extends Error {
  override readonly name = 'StoredDataError';
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function toSlo(row: Record<string, unknown>): StoredSlo {
  const { id, name, service_ids: serviceIds, sli, target, window_days: windowDays, created_at: createdAt } = row;
  if (
    typeof id !== 'string' ||
    typeof name !== 'string' ||
    !Array.isArray(serviceIds) ||
    !serviceIds.every((s): s is string => typeof s === 'string') ||
    !isRecord(sli) ||
    typeof target !== 'string' ||
    typeof windowDays !== 'number' ||
    !(createdAt instanceof Date)
  ) {
    throw new StoredDataError('slos: a row of an unexpected shape');
  }
  return { id, name, serviceIds, sli, target, windowDays, createdAt };
}

/** A count of Postgres (bigint arrives as text). */
function toCount(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new StoredDataError('a count of an unexpected shape');
  return n;
}

function countsOf(row: Record<string, unknown> | undefined, good: string, total: string): Counts {
  return { good: toCount(row?.[good] ?? 0), total: toCount(row?.[total] ?? 0) };
}

/** The condition on check_id/env_id of a results relation; adds its parameters. */
function resultFilter(q: SliQuery, params: unknown[]): string {
  let skip = '';
  if (q.skipEnvIds.length > 0) {
    params.push([...q.skipEnvIds]);
    skip = ` AND NOT (env_id = ANY ($${params.length}::uuid[]))`;
  }
  if (q.envs === null) {
    params.push([...q.checkIds]);
    return `check_id = ANY ($${params.length}::uuid[])${skip}`;
  }
  const checks: string[] = [];
  const envs: string[] = [];
  for (const id of q.checkIds) {
    for (const env of q.envs.get(id) ?? []) {
      checks.push(id);
      envs.push(env);
    }
  }
  params.push(checks, envs);
  return `(check_id, env_id) IN (SELECT * FROM unnest($${params.length - 1}::uuid[], $${params.length}::uuid[]))${skip}`;
}

/**
 * Leading elements of `histogram(latency_ms, 0, 10000, 100)` that hold only values below the threshold (1: below 0, 2: [0, 100) ...).
 * Exact for a threshold on the 100 ms grid up to 10 000 ms; otherwise the bucket with the threshold inside counts as slow. A threshold
 * above 10 000 ms cannot be counted from the histogram: the contract caps it (T-153) and the controller refuses a stored one.
 */
export function fastBuckets(thresholdMs: number): number {
  return Math.min(Math.floor(thresholdMs / 100), 100) + 1;
}

function threshold(q: SliQuery): number {
  if (q.kind !== 'latency' || q.thresholdMs === null) throw new StoredDataError('a latency SLI without a threshold');
  return q.thresholdMs;
}

/** The longest look-back window read from the minute aggregate or the raw results (both kept 30 days). */
const MAX_BURN_WINDOW_MS = 7 * 86_400_000;

export const sqlSloStore: SloStore = {
  async page(t, after, limit) {
    const rows = await t.query(
      `SELECT ${SLO_COLUMNS} FROM slos
        WHERE org_id = $1 AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
        ORDER BY created_at DESC, id DESC LIMIT $4`,
      [t.orgId, after?.at ?? null, after?.id ?? null, limit],
    );
    return rows.map(toSlo);
  },

  async find(t, id, forUpdate) {
    const rows = await t.query(`SELECT ${SLO_COLUMNS} FROM slos WHERE org_id = $1 AND id = $2${forUpdate ? ' FOR UPDATE' : ''}`, [t.orgId, id]);
    return rows[0] === undefined ? null : toSlo(rows[0]);
  },

  async insert(t, id, f) {
    const rows = await t.query(
      `INSERT INTO slos (org_id, id, name, service_ids, sli, target, window_days)
       VALUES ($1, $2, $3, $4::uuid[], $5::jsonb, $6::numeric, $7) RETURNING ${SLO_COLUMNS}`,
      [t.orgId, id, f.name, [...f.serviceIds], JSON.stringify(f.sli), f.target, f.windowDays],
    );
    if (rows[0] === undefined) throw new StoredDataError('slos: the insert returned nothing');
    return toSlo(rows[0]);
  },

  async update(t, id, f) {
    const rows = await t.query(
      `UPDATE slos SET name = $3, service_ids = $4::uuid[], sli = $5::jsonb, target = $6::numeric, window_days = $7
        WHERE org_id = $1 AND id = $2 RETURNING ${SLO_COLUMNS}`,
      [t.orgId, id, f.name, [...f.serviceIds], JSON.stringify(f.sli), f.target, f.windowDays],
    );
    if (rows[0] === undefined) throw new StoredDataError('slos: the locked row is gone');
    return toSlo(rows[0]);
  },

  async existingServices(t, ids) {
    if (ids.length === 0) return [];
    const rows = await t.models.Service.findAll({ where: { id: [...ids] }, attributes: ['id'], transaction: t.transaction });
    return rows.map((row) => row.id);
  },

  async checks(t, ids) {
    if (ids.length === 0) return [];
    const rows = await t.models.Check.findAll({ where: { id: [...ids] }, attributes: ['id', 'serviceId', 'envIds'], transaction: t.transaction });
    return rows.map((row) => ({ id: row.id, serviceId: row.serviceId, envIds: row.envIds ?? null }));
  },

  async companyEnvIds(t) {
    const rows = await t.models.Environment.findAll({ attributes: ['id'], where: { archivedAt: null }, transaction: t.transaction });
    return rows.map((row) => row.id);
  },

  async archivedEnvIds(t) {
    const rows = await t.models.Environment.findAll({ attributes: ['id'], where: { archivedAt: { [Op.ne]: null } }, transaction: t.transaction });
    return rows.map((row) => row.id);
  },

  async serviceEnvIds(t, serviceIds) {
    const map = new Map<string, string[]>();
    if (serviceIds.length === 0) return map;
    const rows = await t.models.ServiceEnv.findAll({ where: { serviceId: [...serviceIds] }, attributes: ['serviceId', 'envId'], transaction: t.transaction });
    for (const row of rows) map.set(row.serviceId, [...(map.get(row.serviceId) ?? []), row.envId]);
    return map;
  },

  async windowCounts(t, q, w, edges) {
    const zero = (): BucketCounts[] => edges.slice(1).map(() => ({ good: 0, total: 0, observedMin: 0 }));
    if (q.checkIds.length === 0 || edges.length < 2) return zero();
    // $1 the edges (width_bucket: i for edges[i - 1] <= time < edges[i]), $2 fromMs, $3 hourlyToMs, $4 toMs, $5 the elapsed minutes of
    // the hour in progress. Only hourly rows of the whole hours and the rows of the hour in progress are read.
    const params: unknown[] = [edges.map((ms) => new Date(ms)), new Date(w.fromMs), new Date(w.hourlyToMs), new Date(w.toMs), Math.round((w.toMs - w.hourlyToMs) / 60_000)];
    const filter = resultFilter(q, params);
    let counts: string;
    // An aggregate row with an event of the SLI: availability ok or fail, latency a measured latency.
    let event: string;
    if (q.kind === 'availability') {
      event = 'total > no_data';
      counts = `SELECT width_bucket(bucket, $1::timestamptz[]) AS i, total - failed - no_data AS good, total - no_data AS total
                  FROM check_results_1h_of_org WHERE ${filter} AND bucket >= $2 AND bucket < $3
                UNION ALL
                SELECT width_bucket(bucket, $1::timestamptz[]), total - failed - no_data, total - no_data
                  FROM check_results_1m_of_org WHERE ${filter} AND bucket >= $3 AND bucket < $4`;
    } else {
      event = 'latency_count > 0';
      // Whole hours from the hourly histogram (exact for a threshold on the 100 ms grid up to 10 000 ms, the cap of the contract;
      // otherwise the bucket with the threshold inside counts as slow), the hour in progress from the raw results (exact).
      params.push(fastBuckets(threshold(q)), threshold(q));
      const fast = params.length - 1;
      counts = `SELECT width_bucket(h.bucket, $1::timestamptz[]) AS i,
                       (SELECT coalesce(sum(x), 0) FROM unnest(h.latency_histogram[1:$${fast}]) AS x) AS good, h.latency_count AS total
                  FROM check_results_1h_of_org AS h WHERE ${filter} AND h.bucket >= $2 AND h.bucket < $3
                UNION ALL
                SELECT width_bucket($3::timestamptz, $1::timestamptz[]), count(*) FILTER (WHERE latency_ms < $${fast + 1}), count(latency_ms)
                  FROM check_results_of_org WHERE ${filter} AND time >= $3 AND time < $4 HAVING count(*) > 0`;
    }
    // Observed minutes at hour precision: 60 per distinct whole hour with an event, the elapsed minutes of the hour in progress when it
    // has one (minute aggregate of that hour only).
    const observed = `SELECT width_bucket(bucket, $1::timestamptz[]) AS i, 60 * count(DISTINCT bucket) AS minutes
                        FROM check_results_1h_of_org WHERE ${filter} AND bucket >= $2 AND bucket < $3 AND ${event} GROUP BY 1
                      UNION ALL
                      SELECT width_bucket($3::timestamptz, $1::timestamptz[]), $5::integer
                        FROM check_results_1m_of_org WHERE ${filter} AND bucket >= $3 AND bucket < $4 AND ${event} HAVING count(*) > 0`;
    const rows = await t.query(
      `SELECT i, coalesce(sum(good), 0)::text AS good, coalesce(sum(total), 0)::text AS total, coalesce(sum(minutes), 0)::text AS minutes FROM (
         SELECT i, good, total, 0 AS minutes FROM (${counts}) AS c
         UNION ALL
         SELECT i, 0, 0, minutes FROM (${observed}) AS o
       ) AS counted GROUP BY i`,
      params,
    );
    const out = zero();
    for (const row of rows) {
      const i = toCount(row['i']);
      // width_bucket: 0 before the first edge, edges.length from the last one on; the conditions keep the rows inside, this is a guard.
      if (i < 1 || i > out.length) throw new StoredDataError('a result outside the buckets of the window');
      out[i - 1] = { ...countsOf(row, 'good', 'total'), observedMin: toCount(row['minutes']) };
    }
    return out;
  },

  async burnCounts(t, q, toMs, windowsMs) {
    const zero = (): Counts[] => windowsMs.map(() => ({ good: 0, total: 0 }));
    if (windowsMs.length === 0) return [];
    const longest = Math.max(...windowsMs);
    if (!windowsMs.every((ms) => Number.isSafeInteger(ms) && ms > 0) || longest > MAX_BURN_WINDOW_MS) throw new RangeError('burn windows: bad input');
    if (q.checkIds.length === 0) return zero();
    // $1 the start of the longest window, $2 toMs, then the start of each window.
    const params: unknown[] = [new Date(toMs - longest), new Date(toMs)];
    const starts = windowsMs.map((ms) => {
      params.push(new Date(toMs - ms));
      return `$${params.length}`;
    });
    const filter = resultFilter(q, params);
    let columns: string[];
    let from: string;
    if (q.kind === 'availability') {
      columns = starts.map(
        (at, k) =>
          `coalesce(sum(total - failed - no_data) FILTER (WHERE bucket >= ${at}), 0)::text AS good_${k}, ` +
          `coalesce(sum(total - no_data) FILTER (WHERE bucket >= ${at}), 0)::text AS total_${k}`,
      );
      from = `check_results_1m_of_org WHERE ${filter} AND bucket >= $1 AND bucket < $2`;
    } else {
      params.push(threshold(q));
      const limit = params.length;
      columns = starts.map(
        (at, k) =>
          `(count(*) FILTER (WHERE latency_ms < $${limit} AND time >= ${at}))::text AS good_${k}, ` +
          `(count(latency_ms) FILTER (WHERE time >= ${at}))::text AS total_${k}`,
      );
      from = `check_results_of_org WHERE ${filter} AND time >= $1 AND time < $2`;
    }
    const row = (await t.query(`SELECT ${columns.join(', ')} FROM ${from}`, params))[0];
    return windowsMs.map((_, k) => countsOf(row, `good_${k}`, `total_${k}`));
  },
};
