// GET /checks/{id}/results: the results of one check in the environments the caller may see (checks.view, objectView: an archived or
// removed environment grants nothing). Read through the security-barrier views of T-023 (the hypertable has no right for the app):
// raw points from check_results_of_org, aggregates from check_results_1m / 1h / uptime_daily (one point per bucket over the
// environments asked for). Newest first, by keyset; the cursor holds the position of the last point of the page and nothing else.
import type { AggregatedResultPoint, RawResultPoint } from '@dozor/contracts/checks';
import { isUuid } from '@dozor/database/client';
import type { z } from 'zod';
import { ApiError } from '../../app/index.ts';
import { percentileOf } from '../services/overview.ts';
import type { Tenant } from './store.ts';

export type ResultStep = '1m' | '1h' | '1d';
type Raw = z.output<typeof RawResultPoint>;
type Aggregated = z.output<typeof AggregatedResultPoint>;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Without `from` the window ends at `to` and is this long; `MAX_SPAN_MS` is the longest window of one request. */
export const DEFAULT_SPAN_MS: Record<ResultStep | 'raw', number> = { raw: DAY_MS, '1m': DAY_MS, '1h': 7 * DAY_MS, '1d': 30 * DAY_MS };
/** Raw and minute data are kept 30 days, hours and days 400 (T-023): a longer window reads nothing more. */
export const MAX_SPAN_MS: Record<ResultStep | 'raw', number> = { raw: 30 * DAY_MS, '1m': 30 * DAY_MS, '1h': 400 * DAY_MS, '1d': 400 * DAY_MS };

const RELATION: Record<ResultStep, string> = { '1m': 'check_results_1m_of_org', '1h': 'check_results_1h_of_org', '1d': 'uptime_daily_of_org' };

export interface ResultsInput {
  readonly checkId: string;
  /** The environments in view, already narrowed by `env`; may be empty. */
  readonly envIds: readonly string[];
  readonly from: Date | undefined;
  readonly to: Date | undefined;
  readonly now: Date;
  readonly step: ResultStep | undefined;
  readonly cursor: string | undefined;
  readonly limit: number;
}

export interface ResultsPage {
  readonly step: ResultStep | null;
  readonly next_cursor: string | null;
  readonly points: (Raw | Aggregated)[];
}

const badCursor = (): ApiError => new ApiError('validation_failed', 'the cursor is not valid', { field: 'query.cursor' });
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function parseTime(text: string): Date {
  const date = new Date(text);
  if (!ISO_MS.test(text) || Number.isNaN(date.getTime()) || date.toISOString() !== text) throw badCursor();
  return date;
}

/** Raw: time, environment and location (several results may share an instant); aggregated: the start of the bucket. */
export function encodeResultsCursor(at: Date, envId?: string, location?: string): string {
  const parts = envId === undefined ? [at.toISOString()] : [at.toISOString(), envId, location ?? ''];
  return Buffer.from(JSON.stringify(parts), 'utf8').toString('base64url');
}

export function decodeResultsCursor(text: string, raw: boolean): { at: Date; envId: string; location: string } {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw badCursor();
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    throw badCursor();
  }
  if (!Array.isArray(parts) || parts.length !== (raw ? 3 : 1) || parts.some((part) => typeof part !== 'string')) throw badCursor();
  const [at = '', envId = '', location = ''] = parts as string[];
  if (raw && (!isUuid(envId) || location.length < 1 || location.length > 64)) throw badCursor();
  return { at: parseTime(at), envId: envId.toLowerCase(), location };
}

/** The window asked for; refused when it is empty, in the wrong order or longer than the data is kept. */
export function windowOf(input: Pick<ResultsInput, 'from' | 'to' | 'now' | 'step'>): { from: Date; to: Date } {
  const kind = input.step ?? 'raw';
  const to = input.to ?? input.now;
  const from = input.from ?? new Date(to.getTime() - DEFAULT_SPAN_MS[kind]);
  if (from.getTime() >= to.getTime()) throw new ApiError('validation_failed', 'from must be before to', { field: 'query.from' });
  if (to.getTime() - from.getTime() > MAX_SPAN_MS[kind]) throw new ApiError('validation_failed', 'the window is longer than the results are kept', { field: 'query.from' });
  return { from, to };
}

const num = (value: unknown): number => (value === null || value === undefined ? 0 : Number(value));

export async function readResults(tenant: Tenant, input: ResultsInput): Promise<ResultsPage> {
  const { from, to } = windowOf(input);
  if (input.envIds.length === 0) return { step: input.step ?? null, next_cursor: null, points: [] };
  return input.step === undefined ? readRaw(tenant, input, from, to) : readAggregated(tenant, input, input.step, from, to);
}

async function readRaw(tenant: Tenant, input: ResultsInput, from: Date, to: Date): Promise<ResultsPage> {
  const params: unknown[] = [tenant.orgId, input.checkId, [...input.envIds], from, to];
  let after = '';
  if (input.cursor !== undefined) {
    const c = decodeResultsCursor(input.cursor, true);
    params.push(c.at, c.envId, c.location);
    after = 'AND (time, env_id, location) < ($6::timestamptz, $7::uuid, $8)';
  }
  params.push(input.limit + 1);
  const rows = await tenant.query(
    `SELECT time, env_id, location, outcome, latency_ms, status, error FROM check_results_of_org
      WHERE org_id = $1 AND check_id = $2 AND env_id = ANY ($3::uuid[]) AND time >= $4 AND time < $5 ${after}
      ORDER BY time DESC, env_id DESC, location DESC LIMIT $${String(params.length)}`,
    params,
  );
  const page = rows.slice(0, input.limit);
  const points = page.map((row): Raw => {
    const outcome = row['outcome'] === 'fail' || row['outcome'] === 'no_data' ? row['outcome'] : 'ok';
    const at = row['time'];
    return {
      time: (at instanceof Date ? at : new Date(String(at))).toISOString(),
      env_id: String(row['env_id']),
      location: String(row['location']),
      ok: outcome === 'ok',
      outcome,
      latency_ms: row['latency_ms'] === null || row['latency_ms'] === undefined ? null : Number(row['latency_ms']),
      status: row['status'] === null || row['status'] === undefined ? null : Number(row['status']),
      error: typeof row['error'] === 'string' ? row['error'] : null,
    };
  });
  const last = page.at(-1);
  const lastAt = last?.['time'];
  const next = rows.length > input.limit && last !== undefined && lastAt instanceof Date ? encodeResultsCursor(lastAt, String(last['env_id']), String(last['location'])) : null;
  return { step: null, next_cursor: next, points };
}

async function readAggregated(tenant: Tenant, input: ResultsInput, step: ResultStep, from: Date, to: Date): Promise<ResultsPage> {
  const relation = RELATION[step];
  const params: unknown[] = [tenant.orgId, input.checkId, [...input.envIds], from, to];
  let after = '';
  if (input.cursor !== undefined) {
    params.push(decodeResultsCursor(input.cursor, false).at);
    after = 'AND bucket < $6::timestamptz';
  }
  params.push(input.limit + 1);
  const rows = await tenant.query(
    `SELECT bucket, sum(total) AS total, sum(failed) AS failed, sum(latency_sum) AS latency_sum, sum(latency_count) AS latency_count, max(latency_max) AS latency_max
       FROM ${relation} WHERE org_id = $1 AND check_id = $2 AND env_id = ANY ($3::uuid[]) AND bucket >= $4 AND bucket < $5 ${after}
      GROUP BY bucket ORDER BY bucket DESC LIMIT $${String(params.length)}`,
    params,
  );
  const page = rows.slice(0, input.limit);
  const buckets = page.map((row) => (row['bucket'] instanceof Date ? row['bucket'] : new Date(String(row['bucket']))));
  // The minute aggregate keeps no histogram: its points have no p95 (null). Hours and days: the histograms of the environments added up.
  const histograms = new Map<number, number[]>();
  if (step !== '1m' && buckets.length > 0) {
    const hist = await tenant.query(
      `SELECT bucket, latency_histogram FROM ${relation} WHERE org_id = $1 AND check_id = $2 AND env_id = ANY ($3::uuid[]) AND bucket = ANY ($4::timestamptz[])`,
      [tenant.orgId, input.checkId, [...input.envIds], buckets],
    );
    for (const row of hist) {
      const at = row['bucket'] instanceof Date ? row['bucket'].getTime() : new Date(String(row['bucket'])).getTime();
      const sum = histograms.get(at) ?? [];
      if (Array.isArray(row['latency_histogram'])) row['latency_histogram'].forEach((count, i) => (sum[i] = (sum[i] ?? 0) + num(count)));
      histograms.set(at, sum);
    }
  }
  const points = page.map((row, i): Aggregated => {
    const at = buckets[i] ?? new Date(0);
    const count = num(row['latency_count']);
    const histogram = histograms.get(at.getTime());
    const max = row['latency_max'] === null || row['latency_max'] === undefined ? null : Number(row['latency_max']);
    return {
      time: at.toISOString(),
      total: num(row['total']),
      failed: num(row['failed']),
      avg_latency_ms: count > 0 ? Math.round((num(row['latency_sum']) / count) * 10) / 10 : null,
      p95_latency_ms: histogram === undefined ? null : percentileOf(histogram, 0.95, max),
    };
  });
  const last = buckets.at(-1);
  return { step, next_cursor: rows.length > input.limit && last !== undefined ? encodeResultsCursor(last) : null, points };
}
