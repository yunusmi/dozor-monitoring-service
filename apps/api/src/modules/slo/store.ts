// Reading and writing SLOs and the counts of their SLI. The tables of T-023 (slos, the results hypertable and its aggregates) have no
// model in ApiModels yet, so those are raw statements in the scope of the request (sql-guard of @dozor/database); the tables of core
// (services, checks, environments) go through their models. Every statement runs in the transaction of the request with app.org_id.
// slos is a table with RLS, and its statements say `org_id = $1` again. The results are read through the security_barrier views
// check_results_of_org, check_results_1m_of_org and check_results_1h_of_org of T-023 (the hypertable and its aggregates have no RLS and
// no grant to dozor_app): each view itself keeps only the rows of app.org_id, so the statements on them carry no org_id predicate.
import type { TenantScope } from '@dozor/database/client';
import type { ApiModels, Cursor } from '../../app/index.ts';
import { BURN_WINDOWS_MS, type BudgetWindows, type Counts } from './budget.ts';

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
  companyEnvIds(t: Tenant): Promise<string[]>;
  /** Environments of each service (disabled ones too); a service without any is missing from the map. */
  serviceEnvIds(t: Tenant, serviceIds: readonly string[]): Promise<Map<string, string[]>>;
  /** Counts of the SLI over the SLO window. */
  windowCounts(t: Tenant, q: SliQuery, w: BudgetWindows): Promise<Counts>;
  /** Counts of the SLI over each window of BURN_WINDOWS_MS that ends at `toMs`, in that order. */
  burnCounts(t: Tenant, q: SliQuery, toMs: number): Promise<[Counts, Counts]>;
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
  if (q.envs === null) {
    params.push([...q.checkIds]);
    return `check_id = ANY ($${params.length}::uuid[])`;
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
  return `(check_id, env_id) IN (SELECT * FROM unnest($${params.length - 1}::uuid[], $${params.length}::uuid[]))`;
}

/**
 * Leading elements of `histogram(latency_ms, 0, 10000, 100)` that hold only values below the threshold (1: below 0, 2: [0, 100) ...).
 * Exact for a threshold on the 100 ms grid up to 10 000 ms. Otherwise the bucket with the threshold inside counts as slow, and ABOVE
 * 10 000 ms every latency of 10 s or more (the last element) counts as slow even when it is below the threshold: the budget of such an
 * SLO is too pessimistic for its whole hours. A cap in the contract or a fallback to the raw results is T-153 (see README.md).
 */
export function fastBuckets(thresholdMs: number): number {
  return Math.min(Math.floor(thresholdMs / 100), 100) + 1;
}

function threshold(q: SliQuery): number {
  if (q.kind !== 'latency' || q.thresholdMs === null) throw new StoredDataError('a latency SLI without a threshold');
  return q.thresholdMs;
}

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
    const rows = await t.models.Environment.findAll({ attributes: ['id'], transaction: t.transaction });
    return rows.map((row) => row.id);
  },

  async serviceEnvIds(t, serviceIds) {
    const map = new Map<string, string[]>();
    if (serviceIds.length === 0) return map;
    const rows = await t.models.ServiceEnv.findAll({ where: { serviceId: [...serviceIds] }, attributes: ['serviceId', 'envId'], transaction: t.transaction });
    for (const row of rows) map.set(row.serviceId, [...(map.get(row.serviceId) ?? []), row.envId]);
    return map;
  },

  async windowCounts(t, q, w) {
    if (q.checkIds.length === 0) return { good: 0, total: 0 };
    const params: unknown[] = [new Date(w.fromMs), new Date(w.hourlyToMs), new Date(w.toMs)];
    const filter = resultFilter(q, params);
    let sql: string;
    if (q.kind === 'availability') {
      sql = `SELECT coalesce(sum(total - failed - no_data), 0)::text AS good, coalesce(sum(total - no_data), 0)::text AS total FROM (
               SELECT total, failed, no_data FROM check_results_1h_of_org WHERE ${filter} AND bucket >= $1 AND bucket < $2
               UNION ALL
               SELECT total, failed, no_data FROM check_results_1m_of_org WHERE ${filter} AND bucket >= $2 AND bucket < $3
             ) AS counted`;
    } else {
      // Whole hours from the hourly histogram (buckets of 100 ms up to 10 s: exact for a threshold on that grid, otherwise the bucket
      // with the threshold inside counts as slow; above 10 000 ms every latency of 10 s or more counts as slow, T-153), the hour in
      // progress from the raw results (exact).
      params.push(fastBuckets(threshold(q)), threshold(q));
      const fast = params.length - 1;
      sql = `SELECT coalesce(sum(good), 0)::text AS good, coalesce(sum(total), 0)::text AS total FROM (
               SELECT (SELECT coalesce(sum(x), 0) FROM unnest(h.latency_histogram[1:$${fast}]) AS x) AS good, h.latency_count AS total
                 FROM check_results_1h_of_org AS h WHERE ${filter} AND h.bucket >= $1 AND h.bucket < $2
               UNION ALL
               SELECT (count(*) FILTER (WHERE latency_ms < $${fast + 1})), count(latency_ms)
                 FROM check_results_of_org WHERE ${filter} AND time >= $2 AND time < $3
             ) AS counted`;
    }
    return countsOf((await t.query(sql, params))[0], 'good', 'total');
  },

  async burnCounts(t, q, toMs) {
    if (q.checkIds.length === 0) return [{ good: 0, total: 0 }, { good: 0, total: 0 }];
    const [short, long] = BURN_WINDOWS_MS;
    const params: unknown[] = [new Date(toMs - short), new Date(toMs - long), new Date(toMs)];
    const filter = resultFilter(q, params);
    let sql: string;
    if (q.kind === 'availability') {
      sql = `SELECT coalesce(sum(total - failed - no_data) FILTER (WHERE bucket >= $1), 0)::text AS good_short,
                    coalesce(sum(total - no_data) FILTER (WHERE bucket >= $1), 0)::text AS total_short,
                    coalesce(sum(total - failed - no_data), 0)::text AS good_long,
                    coalesce(sum(total - no_data), 0)::text AS total_long
               FROM check_results_1m_of_org WHERE ${filter} AND bucket >= $2 AND bucket < $3`;
    } else {
      params.push(threshold(q));
      const limit = params.length;
      sql = `SELECT (count(*) FILTER (WHERE latency_ms < $${limit} AND time >= $1))::text AS good_short,
                    (count(latency_ms) FILTER (WHERE time >= $1))::text AS total_short,
                    (count(*) FILTER (WHERE latency_ms < $${limit}))::text AS good_long,
                    count(latency_ms)::text AS total_long
               FROM check_results_of_org WHERE ${filter} AND time >= $2 AND time < $3`;
    }
    const row = (await t.query(sql, params))[0];
    return [countsOf(row, 'good_short', 'total_short'), countsOf(row, 'good_long', 'total_long')];
  },
};
