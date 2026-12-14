// GET /services/{id}/history (S3/K6, T-342): the day cells of the window and one timeline of the incidents, deploys, maintenance
// windows and check changes of a service. Read only from what exists (results aggregates, incidents, deploys, maintenance_windows,
// audit_log of checks), with raw statements of the scope under the RLS of the company. Every source returns a keyset page of at most
// `limit + 1` rows, and the few rows are merged here. Every source reads one range of an index in its own order (no sort of the company's
// rows); under RLS only leakproof conditions are index conditions, so what is not leakproof is filtered row by row on that range
// (migrations 0004-07 and 0004-08, T-349):
// - deploys: deploys_service_idx; the entries of known checks: audit_log_object_idx, per check id;
// - incidents: incidents_root_service_idx (org_id, root_service_id, started_at DESC, id DESC), the environments filtered;
// - maintenance windows: maintenance_windows_starts_idx (org_id, starts_at DESC, id DESC); the service is filtered row by row
//   (`= ANY (service_ids)` cannot use an index, and the array operators are not leakproof);
// - deleted checks: audit_log_check_deleted_idx, the deletion entries of checks of the company by (at, id) since `from`; the service of
//   their snapshot is filtered row by row (->> is not leakproof), at most MAX_GONE_CHECKS deleted checks.
// A later page reads from the top of the range down to the cursor: the cursor condition (an OR) is a filter, not an index condition.
import { CHECK_KINDS, type CheckKind, isBoundedJsonObject } from '@dozor/contracts/common';
import { HISTORY_DEFAULT_DAYS, HISTORY_KINDS, type HistoryKind, MAX_HISTORY_SPAN_DAYS, type HistoryItem } from '@dozor/contracts/services';
import { objectView, type Subject } from '@dozor/core/config';
import { buildHeatmap, type DayAggregate, uptimePercent } from '@dozor/core/slo';
import { isUuid } from '@dozor/database/client';
import type { z } from 'zod';
import { ApiError, FoundationError } from '../../app/index.ts';
import { checkLabel } from '../checks/view.ts';
import type { DayParams } from './read-params.ts';
import type { Tenant } from './store.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SPAN_MS = MAX_HISTORY_SPAN_DAYS * DAY_MS;
/** Checks deleted since the window began whose entries are still looked for (their deletion entry names the service). */
export const MAX_GONE_CHECKS = 5000;
/** Current checks of a service: the checks module refuses more than 1000. */
const MAX_CHECKS = 2000;

type Item = z.input<typeof HistoryItem>;

// ---------------------------------------------------------------- window and cursor

const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CURSOR_TAG = 'h1';

/** The sort key of the timeline: newest first, then the kind (RANK, higher first), then the id (higher first). */
export interface HistoryKey {
  readonly at: Date;
  readonly kind: HistoryKind;
  readonly id: string;
}

/** Where the last page ended AND the window it was read in. */
export interface HistoryCursor extends HistoryKey {
  readonly from: Date;
  readonly to: Date;
}

const RANK: Readonly<Record<HistoryKind, number>> = { incident: 3, deploy: 2, maintenance: 1, check_change: 0 };

const badCursor = (): ApiError => new ApiError('validation_failed', 'the cursor is not valid', { field: 'query.cursor' });

function parseTime(text: unknown): Date {
  if (typeof text !== 'string' || !ISO_MS.test(text)) throw badCursor();
  const date = new Date(text);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== text) throw badCursor();
  return date;
}

export function encodeHistoryCursor(c: HistoryCursor): string {
  if (!isUuid(c.id)) throw new FoundationError('history: a cursor id is not a uuid');
  return Buffer.from(JSON.stringify([CURSOR_TAG, c.from.toISOString(), c.to.toISOString(), c.at.toISOString(), c.kind, c.id.toLowerCase()]), 'utf8').toString('base64url');
}

/** Anything that is not exactly what encodeHistoryCursor makes is refused. */
export function decodeHistoryCursor(text: string): HistoryCursor {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw badCursor();
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    throw badCursor();
  }
  if (!Array.isArray(parts) || parts.length !== 6 || parts[0] !== CURSOR_TAG) throw badCursor();
  const [, from, to, at, kind, id] = parts as unknown[];
  const known = HISTORY_KINDS.find((k) => k === kind);
  if (known === undefined || typeof id !== 'string' || !isUuid(id)) throw badCursor();
  return { from: parseTime(from), to: parseTime(to), at: parseTime(at), kind: known, id: id.toLowerCase() };
}

const dayStart = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS;

/**
 * The window `[from, to)`: what was asked for, else what the cursor was read in, else the HISTORY_DEFAULT_DAYS UTC days up to the day
 * of `to`, which defaults to now. Refused when empty, reversed or longer than the daily aggregates are kept.
 */
export function historyWindow(input: { readonly from: Date | undefined; readonly to: Date | undefined; readonly now: Date }, cursor?: Pick<HistoryCursor, 'from' | 'to'>): { from: Date; to: Date } {
  const to = input.to ?? cursor?.to ?? input.now;
  const from = input.from ?? cursor?.from ?? new Date(dayStart(to.getTime() - 1) - (HISTORY_DEFAULT_DAYS - 1) * DAY_MS);
  if (from.getTime() >= to.getTime()) throw new ApiError('validation_failed', 'from must be before to', { field: 'query.from' });
  if (to.getTime() - from.getTime() > MAX_SPAN_MS) throw new ApiError('validation_failed', `the window is longer than ${String(MAX_HISTORY_SPAN_DAYS)} days`, { field: 'query.from' });
  return { from, to };
}

// ---------------------------------------------------------------- days

/** Counts of one UTC day: results with data (total minus no_data) and the failed ones. */
export interface DayCount {
  readonly day: number;
  readonly valid: number;
  readonly failed: number;
}

export interface HistoryDayOut {
  readonly date: string;
  readonly state: 'none' | 'up' | 'degraded' | 'down';
  readonly uptime: number | null;
  readonly partial: boolean;
}

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** A count of the database: a safe non-negative integer, else the data is broken and the answer is refused (never shown wrong). */
export function countOf(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (value === null || value === undefined) return 0;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new FoundationError('a result count is not a count');
  return n;
}

/**
 * One cell per UTC day the window touches, oldest first, classified by core; `partial` while the day is still running. The uptime is
 * over the whole days of the cells (the aggregate is daily), cut to 2 decimals.
 */
export function historyDays(counts: readonly DayCount[], from: Date, to: Date, now: Date, params: DayParams): { days: HistoryDayOut[]; uptime: number | null } {
  const first = dayStart(from.getTime());
  const last = dayStart(to.getTime() - 1);
  const count = Math.round((last - first) / DAY_MS) + 1;
  const byDay = new Map<number, { valid: number; failed: number }>();
  for (const c of counts) {
    const day = dayStart(c.day);
    if (day < first || day > last) continue;
    const sum = byDay.get(day) ?? { valid: 0, failed: 0 };
    sum.valid += c.valid;
    sum.failed += c.failed;
    byDay.set(day, sum);
  }
  const aggregates: DayAggregate[] = [...byDay].map(([day, sum]) => ({ day: isoDay(day), total: sum.valid, good: Math.min(sum.valid, Math.max(0, sum.valid - sum.failed)) }));
  const cells = buildHeatmap({ days: aggregates, endDay: isoDay(last), count, endDayComplete: true, downBelowMilli: params.downBelowMilli });
  let good = 0;
  let total = 0;
  const days = cells.map((cell): HistoryDayOut => {
    good += cell.good;
    total += cell.total;
    return { date: cell.day, state: cell.state, uptime: cell.uptimePercent, partial: Date.parse(`${cell.day}T00:00:00.000Z`) + DAY_MS > now.getTime() };
  });
  return { days, uptime: uptimePercent(good, total) };
}

/** Daily counts of the checks of a service in the environments shown, over the UTC days of the window. */
export async function readDayCounts(tenant: Tenant, serviceId: string, envIds: readonly string[], from: Date, to: Date): Promise<DayCount[]> {
  if (envIds.length === 0) return [];
  const rows = await tenant.query(
    `SELECT r.bucket AS day, sum(r.total - r.no_data)::bigint AS valid, sum(r.failed)::bigint AS failed
       FROM public.uptime_daily_of_org AS r JOIN public.checks AS c ON c.org_id = r.org_id AND c.id = r.check_id
      WHERE r.org_id = $1 AND c.service_id = $2 AND r.env_id = ANY ($3::uuid[]) AND r.bucket >= $4 AND r.bucket <= $5
      GROUP BY r.bucket`,
    [tenant.orgId, serviceId, [...envIds], new Date(dayStart(from.getTime())), new Date(dayStart(to.getTime() - 1))],
  );
  return rows.map((row) => ({ day: dateOf(row['day']).getTime(), valid: countOf(row['valid']), failed: countOf(row['failed']) }));
}

// ---------------------------------------------------------------- the timeline

export interface Keyed<T> {
  readonly key: HistoryKey;
  readonly item: T;
}

/** Descending order of the timeline: a negative number when `a` comes first. */
export function compareKeys(a: HistoryKey, b: HistoryKey): number {
  const at = b.at.getTime() - a.at.getTime();
  if (at !== 0) return at;
  const rank = RANK[b.kind] - RANK[a.kind];
  if (rank !== 0) return rank;
  return a.id === b.id ? 0 : a.id < b.id ? 1 : -1;
}

/**
 * One page from the pages of every source (each read with `limit + 1` rows below the cursor, sorted). A source that returned more than
 * `limit` rows is complete only down to its last row, so only rows at or above the highest such row (the boundary) are taken; rows the
 * caller may not see are dropped after that. With fewer visible rows than the page holds, the next page starts below the boundary: a
 * page may be short (or empty) while there is more, and the cursor always moves.
 */
export function mergePage<T>(sources: readonly (readonly Keyed<T>[])[], limit: number, visible: (row: Keyed<T>) => boolean): { rows: Keyed<T>[]; next: HistoryKey | null } {
  let boundary: HistoryKey | null = null;
  for (const rows of sources) {
    if (rows.length <= limit) continue;
    const last = rows[rows.length - 1];
    if (last !== undefined && (boundary === null || compareKeys(last.key, boundary) < 0)) boundary = last.key;
  }
  const eligible = sources
    .flat()
    .filter((row) => boundary === null || compareKeys(row.key, boundary) <= 0)
    .sort((a, b) => compareKeys(a.key, b.key));
  const shown = eligible.filter(visible);
  if (shown.length > limit) {
    const rows = shown.slice(0, limit);
    return { rows, next: rows[rows.length - 1]?.key ?? null };
  }
  return { rows: shown, next: boundary };
}

/** `(at, kind, id) < cursor` for a source of one kind, as SQL over its columns; pushes its parameters. */
export function belowCursor(atColumn: string, idColumn: string, kind: HistoryKind, cursor: HistoryKey | undefined, params: unknown[]): string {
  if (cursor === undefined) return 'TRUE';
  params.push(cursor.at);
  const at = `$${String(params.length)}`;
  const own = RANK[kind];
  const other = RANK[cursor.kind];
  if (own < other) return `${atColumn} <= ${at}`;
  if (own > other) return `${atColumn} < ${at}`;
  params.push(cursor.id);
  return `(${atColumn} < ${at} OR (${atColumn} = ${at} AND ${idColumn} < $${String(params.length)}::uuid))`;
}

export interface TimelineInput {
  readonly serviceId: string;
  /** The environments shown; incidents and deploys of other environments are never read. */
  readonly envIds: readonly string[];
  readonly from: Date;
  readonly to: Date;
  readonly cursor: HistoryKey | undefined;
  readonly limit: number;
  /** Who reads, the environments of the company and those of the service: whether a check change may be shown (Q-51). */
  readonly subject: Subject;
  readonly companyEnvIds: readonly string[];
  readonly serviceEnvIds: readonly string[];
  /** `env` was asked: a check whose environments are unknown is not shown. */
  readonly narrowed: boolean;
}

const str = (value: unknown): string => {
  if (typeof value !== 'string') throw new FoundationError('history: a text column is not text');
  return value;
};
const strOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : str(value));
const dateOf = (value: unknown): Date => {
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new FoundationError('history: a time column is not a time');
  return date;
};
const iso = (value: unknown): string => dateOf(value).toISOString();
const isoOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : iso(value));

function oneOf<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  const found = allowed.find((a) => a === value);
  if (found === undefined) throw new FoundationError(`history: unknown ${what}`);
  return found;
}

const key = (kind: HistoryKind, row: Record<string, unknown>): HistoryKey => ({ at: dateOf(row['at']), kind, id: str(row['id']).toLowerCase() });

async function incidentRows(tenant: Tenant, input: TimelineInput): Promise<Keyed<Item>[]> {
  if (input.envIds.length === 0) return [];
  const params: unknown[] = [tenant.orgId, input.serviceId, [...input.envIds], input.from, input.to];
  const page = belowCursor('started_at', 'id', 'incident', input.cursor, params);
  params.push(input.limit + 1);
  const rows = await tenant.query(
    `SELECT id, number, env_id, severity, status, title, started_at AS at, resolved_at FROM public.incidents
      WHERE org_id = $1 AND root_service_id = $2 AND env_id = ANY ($3::uuid[]) AND started_at >= $4 AND started_at < $5 AND ${page}
      ORDER BY started_at DESC, id DESC LIMIT $${String(params.length)}`,
    params,
  );
  return rows.map((row) => ({
    key: key('incident', row),
    item: {
      kind: 'incident',
      id: str(row['id']),
      at: iso(row['at']),
      env_id: str(row['env_id']),
      number: Number(row['number']),
      title: str(row['title']),
      severity: oneOf(row['severity'], ['warning', 'critical'] as const, 'incident severity'),
      status: oneOf(row['status'], ['triggered', 'acknowledged', 'resolved'] as const, 'incident status'),
      ended_at: isoOrNull(row['resolved_at']),
    },
  }));
}

async function deployRows(tenant: Tenant, input: TimelineInput): Promise<Keyed<Item>[]> {
  if (input.envIds.length === 0) return [];
  const params: unknown[] = [tenant.orgId, input.serviceId, [...input.envIds], input.from, input.to];
  const page = belowCursor('at', 'id', 'deploy', input.cursor, params);
  params.push(input.limit + 1);
  const rows = await tenant.query(
    `SELECT id, env_id, version, deployed_by, source, at FROM public.deploys
      WHERE org_id = $1 AND service_id = $2 AND env_id = ANY ($3::uuid[]) AND at >= $4 AND at < $5 AND ${page}
      ORDER BY at DESC, id DESC LIMIT $${String(params.length)}`,
    params,
  );
  return rows.map((row) => ({
    key: key('deploy', row),
    item: {
      kind: 'deploy',
      id: str(row['id']),
      at: iso(row['at']),
      env_id: str(row['env_id']),
      version: str(row['version']),
      deployed_by: str(row['deployed_by']),
      source: oneOf(row['source'], ['ci', 'manual'] as const, 'deploy source'),
    },
  }));
}

/** Maintenance windows name services, not environments: a window of a visible service is shown whatever `env` says. */
async function maintenanceRows(tenant: Tenant, input: TimelineInput): Promise<Keyed<Item>[]> {
  const params: unknown[] = [tenant.orgId, input.serviceId, input.from, input.to];
  const page = belowCursor('starts_at', 'id', 'maintenance', input.cursor, params);
  params.push(input.limit + 1);
  const rows = await tenant.query(
    `SELECT id, title, starts_at AS at, ends_at FROM public.maintenance_windows
      WHERE org_id = $1 AND $2::uuid = ANY (service_ids) AND starts_at >= $3 AND starts_at < $4 AND ${page}
      ORDER BY starts_at DESC, id DESC LIMIT $${String(params.length)}`,
    params,
  );
  return rows.map((row) => ({
    key: key('maintenance', row),
    item: { kind: 'maintenance', id: str(row['id']), at: iso(row['at']), env_id: null, title: str(row['title']), ended_at: iso(row['ends_at']) },
  }));
}

/** What is known of a check of the service: its kind and own environments (null: those of the service; undefined: unknown). */
export interface KnownCheck {
  readonly kind: CheckKind | null;
  readonly envIds: readonly string[] | null | undefined;
  readonly gone: boolean;
}

const checkKind = (value: unknown): CheckKind | null => CHECK_KINDS.find((k) => k === value) ?? null;

/** A list of environment ids from a column or a snapshot: null stays null, a list of uuids is that list, anything else is unknown. */
export function envListOf(value: unknown): readonly string[] | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value)) return undefined;
  const ids = (value as unknown[]).filter((id): id is string => typeof id === 'string' && isUuid(id)).map((id) => id.toLowerCase());
  return ids.length === value.length ? ids : undefined;
}

/**
 * Whether a change of a check may be shown (Q-51): the environments the caller sees of the check (core objectView over its own list
 * and those of the service) meet the environments shown. A check whose environments are no longer known is shown only to a caller of
 * every environment who did not narrow the answer to one.
 */
export function checkChangeVisible(check: KnownCheck | undefined, input: Pick<TimelineInput, 'subject' | 'companyEnvIds' | 'serviceEnvIds' | 'envIds' | 'narrowed'>): boolean {
  if (check === undefined || check.envIds === undefined) return input.subject.envScope === null && !input.narrowed;
  const view = objectView(input.subject, { kind: 'check', envIds: check.envIds, serviceEnvIds: [...input.serviceEnvIds] }, input.companyEnvIds);
  return view.visible && view.envIds.some((id) => input.envIds.includes(id));
}

const FIELD = /^[a-z][a-z0-9_]{0,63}$/;

/** The setting names an update changed (never values): known-looking names only, sorted, at most 50. */
export function changedFields(keys: unknown): string[] {
  if (!Array.isArray(keys)) return [];
  return [...new Set((keys as unknown[]).filter((k): k is string => typeof k === 'string' && FIELD.test(k)))].sort().slice(0, 50);
}

export function changeOf(hasBefore: boolean, hasAfter: boolean): 'created' | 'updated' | 'deleted' {
  if (hasBefore && !hasAfter) return 'deleted';
  if (hasAfter && !hasBefore) return 'created';
  return 'updated';
}

interface CheckChangeRow {
  readonly key: HistoryKey;
  readonly checkId: string;
  readonly item: Item & { kind: 'check_change' };
}

async function checkChanges(tenant: Tenant, input: TimelineInput): Promise<{ rows: CheckChangeRow[]; known: Map<string, KnownCheck> }> {
  const known = new Map<string, KnownCheck>();
  const current = await tenant.query(`SELECT id::text AS id, kind, env_ids::text[] AS env_ids FROM public.checks WHERE org_id = $1 AND service_id = $2 ORDER BY id LIMIT $3`, [
    tenant.orgId,
    input.serviceId,
    MAX_CHECKS,
  ]);
  for (const row of current) known.set(str(row['id']).toLowerCase(), { kind: checkKind(row['kind']), envIds: envListOf(row['env_ids']), gone: false });
  // Checks deleted since the window began: their deletion entry still names the service (an update entry holds only what changed).
  // Oldest first from `from`, so the cap of MAX_GONE_CHECKS keeps the deletions nearest the window (a past window keeps its own).
  const gone = await tenant.query(
    `SELECT object_id, diff->'before'->>'kind' AS kind, jsonb_typeof(diff->'before'->'env_ids') AS env_type,
            diff->'before'->'env_ids' AS env_ids
       FROM public.audit_log
      WHERE org_id = $1 AND object_type = 'check' AND at >= $2 AND diff->'before'->>'service_id' = $3 AND diff->'after' IS NULL
        AND jsonb_typeof(diff->'before') = 'object' AND object_id IS NOT NULL
      ORDER BY at ASC, id ASC LIMIT $4`,
    [tenant.orgId, input.from, input.serviceId, MAX_GONE_CHECKS],
  );
  // A check id is deleted once: the first entry of a check wins (`known.has` below).
  for (const row of gone) {
    const id = strOrNull(row['object_id'])?.toLowerCase();
    if (id === undefined || !isUuid(id) || known.has(id)) continue;
    // JSON null: those of the service; a key missing from the snapshot (or anything else) is unknown, never "the service's".
    const type = row['env_type'];
    const envIds = type === 'null' ? null : type === 'array' ? envListOf(row['env_ids']) : undefined;
    known.set(id, { kind: checkKind(row['kind']), envIds, gone: true });
  }
  // Only the entries of checks the caller may see are read, so hidden changes never take the places of a page (readTimeline filters
  // again as a second guard).
  const visible = [...known].flatMap(([id, check]) => (checkChangeVisible(check, input) ? [id] : []));
  if (visible.length === 0) return { rows: [], known };

  const params: unknown[] = [tenant.orgId, visible, input.from, input.to];
  const page = belowCursor('at', 'id', 'check_change', input.cursor, params);
  params.push(input.limit + 1);
  const rows = await tenant.query(
    `SELECT id, at, object_id, actor_type,
            coalesce(jsonb_typeof(diff->'before') = 'object', false) AS has_before,
            coalesce(jsonb_typeof(diff->'after') = 'object', false) AS has_after,
            ARRAY(SELECT jsonb_object_keys(
              (CASE WHEN jsonb_typeof(diff->'before') = 'object' THEN diff->'before' ELSE '{}'::jsonb END) ||
              (CASE WHEN jsonb_typeof(diff->'after') = 'object' THEN diff->'after' ELSE '{}'::jsonb END))) AS fields
       FROM public.audit_log
      WHERE org_id = $1 AND object_type = 'check' AND object_id = ANY ($2::text[]) AND at >= $3 AND at < $4 AND ${page}
      ORDER BY at DESC, id DESC LIMIT $${String(params.length)}`,
    params,
  );
  return {
    known,
    rows: rows.map((row) => {
      const checkId = str(row['object_id']).toLowerCase();
      const change = changeOf(row['has_before'] === true, row['has_after'] === true);
      return {
        key: key('check_change', row),
        checkId,
        item: {
          kind: 'check_change',
          id: str(row['id']),
          at: iso(row['at']),
          env_id: null,
          check_id: checkId,
          change,
          check_kind: known.get(checkId)?.kind ?? null,
          name: null,
          fields: change === 'updated' ? changedFields(row['fields']) : [],
          actor_type: oneOf(row['actor_type'], ['user', 'token', 'system'] as const, 'actor type'),
        },
      };
    }),
  };
}

/** Labels (core of the checks module) of the checks a page shows: the stored config, or that of the deletion entry. */
async function labelsOf(tenant: Tenant, ids: readonly string[], known: ReadonlyMap<string, KnownCheck>): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  const live = ids.filter((id) => known.get(id)?.gone === false);
  const gone = ids.filter((id) => known.get(id)?.gone === true);
  const rows = [
    ...(live.length === 0 ? [] : await tenant.query(`SELECT id::text AS id, kind, config FROM public.checks WHERE org_id = $1 AND id = ANY ($2::uuid[])`, [tenant.orgId, live])),
    ...(gone.length === 0
      ? []
      : await tenant.query(
          `SELECT object_id AS id, diff->'before'->>'kind' AS kind, diff->'before'->'config' AS config FROM public.audit_log
            WHERE org_id = $1 AND object_type = 'check' AND object_id = ANY ($2::text[]) AND diff->'after' IS NULL AND jsonb_typeof(diff->'before') = 'object'
            ORDER BY at DESC, id DESC LIMIT $3`,
          [tenant.orgId, gone, MAX_GONE_CHECKS],
        )),
  ];
  for (const row of rows) {
    const kind = checkKind(row['kind']);
    const config = row['config'];
    // Newest entry first: the first label of a check wins.
    if (kind === null || !isBoundedJsonObject(config) || labels.has(str(row['id']).toLowerCase())) continue;
    labels.set(str(row['id']).toLowerCase(), checkLabel({ kind, config }));
  }
  return labels;
}

/** One page of the timeline of a service, newest first. */
export async function readTimeline(tenant: Tenant, input: TimelineInput): Promise<{ items: Item[]; next: HistoryKey | null }> {
  const incidents = await incidentRows(tenant, input);
  const deploys = await deployRows(tenant, input);
  const maintenance = await maintenanceRows(tenant, input);
  const changes = await checkChanges(tenant, input);
  const checkOf = new Map(changes.rows.map((row) => [row.item.id, row.checkId]));
  const { rows, next } = mergePage<Item>([incidents, deploys, maintenance, changes.rows], input.limit, (row) => {
    if (row.item.kind !== 'check_change') return true;
    return checkChangeVisible(changes.known.get(checkOf.get(row.item.id) ?? ''), input);
  });
  const shownChecks = [...new Set(rows.flatMap((row) => (row.item.kind === 'check_change' ? [row.item.check_id] : [])))];
  const labels = shownChecks.length === 0 ? new Map<string, string>() : await labelsOf(tenant, shownChecks, changes.known);
  const items = rows.map((row) => (row.item.kind === 'check_change' ? { ...row.item, name: labels.get(row.item.check_id) ?? null } : row.item));
  return { items, next };
}
