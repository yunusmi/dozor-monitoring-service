// GET /checks/{id}/results: the results of one check in the environments the caller may see (checks.view, objectView: an archived or
// removed environment grants nothing). Read through the security-barrier views of T-023 (the hypertable has no right for the app):
// raw points from check_results_of_org, aggregates from check_results_1m / 1h / uptime_daily (one point per bucket over the
// environments asked for). Newest first, by keyset; the cursor holds the position of the last point of the page and nothing else.
import type { AggregatedResultPoint, RawResultPoint } from '@dozor/contracts/checks';
import { isUuid } from '@dozor/database/client';
import type { z } from 'zod';
import { ApiError, FoundationError } from '../../app/index.ts';
import { percentileOf } from '../services/overview.ts';
import { certOf } from './cert.ts';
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
  /** An SSL check: each raw point carries the certificate its stored details hold (cert.ts), `days_left` counted on `now`. */
  readonly ssl: boolean;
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
const OUTCOMES = ['ok', 'fail', 'no_data'] as const;
type Outcome = (typeof OUTCOMES)[number];

function parseTime(text: unknown): Date {
  if (typeof text !== 'string' || !ISO_MS.test(text)) throw badCursor();
  const date = new Date(text);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== text) throw badCursor();
  return date;
}

/**
 * Where the last page ended AND the window it was read in, so that a default window (`to` = now) does not slide between pages.
 * `kind` is `raw` or the step: a cursor of one kind is refused by another. Times are exact milliseconds: the time of every result
 * column is timestamptz(3) (migration 0002-01), so nothing finer exists to lose.
 */
export interface ResultsCursor {
  readonly kind: 'raw' | ResultStep;
  readonly from: Date;
  readonly to: Date;
  readonly at: Date;
  /** Raw only: the rest of the sort key (time, env, location, outcome). */
  readonly envId: string;
  readonly location: string;
  readonly outcome: Outcome;
}

export function encodeResultsCursor(c: ResultsCursor): string {
  const head = [c.kind, c.from.toISOString(), c.to.toISOString(), c.at.toISOString()];
  return Buffer.from(JSON.stringify(c.kind === 'raw' ? [...head, c.envId, c.location, c.outcome] : head), 'utf8').toString('base64url');
}

export function decodeResultsCursor(text: string, kind: 'raw' | ResultStep): ResultsCursor {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw badCursor();
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    throw badCursor();
  }
  if (!Array.isArray(parts) || parts.length !== (kind === 'raw' ? 7 : 4) || parts[0] !== kind) throw badCursor();
  const [, from, to, at, envId = '', location = '', outcome = 'ok'] = parts as unknown[];
  const base = { kind, from: parseTime(from), to: parseTime(to), at: parseTime(at) };
  if (kind !== 'raw') return { ...base, envId: '', location: '', outcome: 'ok' };
  if (typeof envId !== 'string' || !isUuid(envId) || typeof location !== 'string' || location.length < 1 || location.length > 64 || !OUTCOMES.some((o) => o === outcome)) throw badCursor();
  return { ...base, envId: envId.toLowerCase(), location, outcome: outcome as Outcome };
}

/**
 * The window of a request: what was asked for, else what the cursor was read in (so every page sees the same window), else the default
 * one ending now. Refused when it is empty, reversed or longer than the data is kept.
 */
export function windowOf(input: Pick<ResultsInput, 'from' | 'to' | 'now' | 'step'>, cursor?: Pick<ResultsCursor, 'from' | 'to'>): { from: Date; to: Date } {
  const kind = input.step ?? 'raw';
  const to = input.to ?? cursor?.to ?? input.now;
  const from = input.from ?? cursor?.from ?? new Date(to.getTime() - DEFAULT_SPAN_MS[kind]);
  if (from.getTime() >= to.getTime()) throw new ApiError('validation_failed', 'from must be before to', { field: 'query.from' });
  if (to.getTime() - from.getTime() > MAX_SPAN_MS[kind]) throw new ApiError('validation_failed', 'the window is longer than the results are kept', { field: 'query.from' });
  return { from, to };
}

const num = (value: unknown): number => (value === null || value === undefined ? 0 : Number(value));
const asDate = (value: unknown): Date => (value instanceof Date ? value : new Date(String(value)));

export async function readResults(tenant: Tenant, input: ResultsInput): Promise<ResultsPage> {
  const cursor = input.cursor === undefined ? undefined : decodeResultsCursor(input.cursor, input.step ?? 'raw');
  const { from, to } = windowOf(input, cursor);
  if (input.envIds.length === 0) return { step: input.step ?? null, next_cursor: null, points: [] };
  return input.step === undefined ? readRaw(tenant, input, from, to, cursor) : readAggregated(tenant, input, input.step, from, to, cursor);
}

/**
 * Raw points, newest first by (time, env, location, outcome): a heartbeat no_data row may share the instant, environment and location
 * of the judged one (T-191), so the outcome is part of the key. One LATERAL read per environment takes at most `limit + 1` rows from
 * the index (org, check, env, time DESC) and the few rows are merged: a page never reads or sorts the whole window.
 */
async function readRaw(tenant: Tenant, input: ResultsInput, from: Date, to: Date, cursor: ResultsCursor | undefined): Promise<ResultsPage> {
  const params: unknown[] = [tenant.orgId, input.checkId, [...input.envIds], from, to, input.limit + 1];
  let inner = '';
  if (cursor !== undefined) {
    params.push(cursor.at, cursor.envId, cursor.location, cursor.outcome);
    // The index range first (time <= cursor), then the exact key. It is applied INSIDE each environment, before its LIMIT: a row
    // already served never takes a place of the next page.
    inner = 'AND r.time <= $7::timestamptz AND (r.time, r.env_id, r.location, r.outcome) < ($7::timestamptz, $8::uuid, $9, $10)';
  }
  // An SSL check: only the parts of the payload the certificate is read from leave the database (the payload is bounded by its
  // column check, 64 KiB), never the whole payload.
  const certColumns = input.ssl
    ? `, r.payload->'kind' AS p_kind, jsonb_typeof(r.payload #> '{details,chain}') AS p_chain, r.payload #> '{details,chain,0}' AS p_leaf, r.payload #> '{details,tls_version}' AS p_tls`
    : '';
  const rows = await tenant.query(
    `SELECT m.*
       FROM unnest($3::uuid[]) AS e
      CROSS JOIN LATERAL (
        SELECT r.time, r.env_id, r.location, r.outcome, r.latency_ms, r.status, r.error${certColumns} FROM check_results_of_org r
         WHERE r.org_id = $1 AND r.check_id = $2 AND r.env_id = e AND r.time >= $4 AND r.time < $5 ${inner}
         ORDER BY r.time DESC, r.location DESC, r.outcome DESC LIMIT $6
      ) m
      ORDER BY m.time DESC, m.env_id DESC, m.location DESC, m.outcome DESC LIMIT $6`,
    params,
  );
  const page = rows.slice(0, input.limit);
  const points = page.map((row): Raw => {
    const outcome = row['outcome'];
    if (outcome !== 'ok' && outcome !== 'fail' && outcome !== 'no_data') throw new FoundationError('a stored result has an outcome that is not ok, fail or no_data');
    return {
      time: asDate(row['time']).toISOString(),
      env_id: String(row['env_id']),
      location: String(row['location']),
      ok: outcome === 'ok',
      outcome,
      latency_ms: row['latency_ms'] === null || row['latency_ms'] === undefined ? null : Number(row['latency_ms']),
      status: row['status'] === null || row['status'] === undefined ? null : Number(row['status']),
      error: typeof row['error'] === 'string' ? row['error'] : null,
      ...(input.ssl ? { cert: certOf({ kind: row['p_kind'], chainType: row['p_chain'], leaf: row['p_leaf'], tls: row['p_tls'] }, input.now.getTime()) } : {}),
    };
  });
  const last = points.at(-1);
  const next =
    rows.length > input.limit && last !== undefined
      ? encodeResultsCursor({ kind: 'raw', from, to, at: new Date(last.time), envId: last.env_id, location: last.location, outcome: last.outcome })
      : null;
  return { step: null, next_cursor: next, points };
}

const WIDTH: Record<ResultStep, string> = { '1m': '1 minute', '1h': '1 hour', '1d': '1 day' };

/**
 * One point per bucket over the environments in view. `from` is rounded DOWN to the start of its bucket (the same time_bucket as the
 * aggregate), so the partial first bucket is a whole one and nothing of it is dropped. `total` excludes no_data as every reader does
 * (T-191, overview.ts); `failed` never counted it. A bucket of no_data only stays, with total 0 and no latency.
 */
async function readAggregated(tenant: Tenant, input: ResultsInput, step: ResultStep, from: Date, to: Date, cursor: ResultsCursor | undefined): Promise<ResultsPage> {
  const relation = RELATION[step];
  const params: unknown[] = [tenant.orgId, input.checkId, [...input.envIds], from, to, input.limit + 1];
  let after = '';
  if (cursor !== undefined) {
    params.push(cursor.at);
    after = 'AND bucket < $7::timestamptz';
  }
  const rows = await tenant.query(
    `SELECT bucket, sum(total) - sum(no_data) AS total, sum(failed) AS failed, sum(latency_sum) AS latency_sum, sum(latency_count) AS latency_count, max(latency_max) AS latency_max
       FROM ${relation} WHERE org_id = $1 AND check_id = $2 AND env_id = ANY ($3::uuid[]) AND bucket >= time_bucket('${WIDTH[step]}'::interval, $4::timestamptz) AND bucket < $5 ${after}
      GROUP BY bucket ORDER BY bucket DESC LIMIT $6`,
    params,
  );
  const page = rows.slice(0, input.limit);
  const buckets = page.map((row) => asDate(row['bucket']));
  // The minute aggregate keeps no histogram: its points have no p95 (null). Hours and days: the histograms of the environments added up.
  const histograms = new Map<number, number[]>();
  if (step !== '1m' && buckets.length > 0) {
    const hist = await tenant.query(
      `SELECT bucket, latency_histogram FROM ${relation} WHERE org_id = $1 AND check_id = $2 AND env_id = ANY ($3::uuid[]) AND bucket = ANY ($4::timestamptz[])`,
      [tenant.orgId, input.checkId, [...input.envIds], buckets],
    );
    for (const row of hist) {
      const at = asDate(row['bucket']).getTime();
      const sum = histograms.get(at) ?? [];
      if (Array.isArray(row['latency_histogram'])) row['latency_histogram'].forEach((count, i) => (sum[i] = (sum[i] ?? 0) + num(count)));
      histograms.set(at, sum);
    }
    // histogram() counts a row without a latency (a timeout, no_data) in one of the lowest buckets (below 0 or [0, 100) ms, as the
    // bucket was aligned): those rows are taken out of both, or an hour without a single answer would show a p95 of 95 ms. A bucket
    // without any latency has no histogram at all.
    page.forEach((row, i) => {
      const key = buckets[i]?.getTime() ?? NaN;
      const sum = histograms.get(key);
      if (sum === undefined) return;
      if (num(row['latency_count']) <= 0) {
        histograms.delete(key);
        return;
      }
      let excess = Math.max(0, sum.reduce((n, c) => n + (c ?? 0), 0) - num(row['latency_count']));
      for (const index of [1, 0]) {
        const taken = Math.min(excess, sum[index] ?? 0);
        sum[index] = (sum[index] ?? 0) - taken;
        excess -= taken;
      }
    });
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
  const next = rows.length > input.limit && last !== undefined ? encodeResultsCursor({ kind: step, from, to, at: last, envId: '', location: '', outcome: 'ok' }) : null;
  return { step, next_cursor: next, points };
}
