import type { AlertRecord, IncidentRecord, PageRecord } from '@dozor/core/slo';
import { isRecord, str, time, type Api } from '../slo/shared';

/**
 * I2 reads raw records and lets `@dozor/core/slo` (`computeAnalytics`) do every count, mean, delta and per-day split.
 * The contract has only `GET /analytics?period=Nd` -> {count, mtta, mttr, suppressed, noisy_checks[], oncall_load[]}: no previous period,
 * no days, no severity, no names. The mockup needs all of them, so ASSUMED (gap to raise with the backend), one place to change:
 *
 *   GET /analytics/records?from=<iso>&to=<iso>   (from = start of the PREVIOUS period, to = end of the current one; both at most 400 days back, Q-62)
 *   200 {
 *     incidents: [{id, check_id, severity: "warning"|"critical", started_at, acked_at|null, acked_by|null, resolved_at|null, maintenance: boolean}],
 *     alerts:    [{check_id, at, suppressed: boolean}],
 *     pages:     [{user_id, at}],
 *     names:     {checks: {<id>: "<name>"}, users: {<id>: "<name>"}},
 *     previous_available: boolean   // false when the previous period is older than what is kept (raw data 30 days; 1h and daily aggregates 400 days, Q-62)
 *   }
 *
 * A row that does not read fails the whole answer (a dropped incident would skew every number). `uptime_daily` is in UTC but the days of
 * this screen are local days of the company's zone (core). The server applies role and env_scope: the client never filters by role.
 */
export interface AnalyticsRecords {
  readonly incidents: readonly IncidentRecord[];
  readonly alerts: readonly AlertRecord[];
  readonly pages: readonly PageRecord[];
  readonly checkNames: ReadonlyMap<string, string>;
  readonly userNames: ReadonlyMap<string, string>;
  readonly previousAvailable: boolean;
}

export interface AnalyticsSource {
  load(range: { fromMs: number; toMs: number }, signal: AbortSignal): Promise<AnalyticsRecords>;
}

const bad = (what: string): never => { throw new TypeError(`analytics: unreadable ${what}`); };

function list(raw: Record<string, unknown>, key: string): readonly unknown[] {
  const v = raw[key];
  return Array.isArray(v) ? (v as unknown[]) : bad(key);
}

function nullableTime(v: unknown, what: string): number | null {
  if (v === null || v === undefined) return null;
  return time(v) ?? bad(what);
}

function names(raw: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!isRecord(raw)) return out;
  for (const [id, name] of Object.entries(raw)) if (typeof name === 'string') out.set(id, name);
  return out;
}

export function parseRecords(raw: unknown): AnalyticsRecords {
  if (!isRecord(raw)) return bad('answer');
  const incidents = list(raw, 'incidents').map((r): IncidentRecord => {
    if (!isRecord(r)) return bad('incident');
    const severity = r['severity'];
    if (severity !== 'warning' && severity !== 'critical') return bad('severity');
    return {
      id: str(r['id']) ?? bad('incident id'),
      checkId: str(r['check_id']) ?? bad('check id'),
      severity,
      startedAtMs: time(r['started_at']) ?? bad('started_at'),
      ackedAtMs: nullableTime(r['acked_at'], 'acked_at'),
      ackedBy: r['acked_by'] === null || r['acked_by'] === undefined ? null : (str(r['acked_by']) ?? bad('acked_by')),
      resolvedAtMs: nullableTime(r['resolved_at'], 'resolved_at'),
      maintenance: r['maintenance'] === true,
    };
  });
  const alerts = list(raw, 'alerts').map((r): AlertRecord => {
    if (!isRecord(r) || typeof r['suppressed'] !== 'boolean') return bad('alert');
    return { checkId: str(r['check_id']) ?? bad('check id'), atMs: time(r['at']) ?? bad('alert at'), suppressed: r['suppressed'] };
  });
  const pages = list(raw, 'pages').map((r): PageRecord => {
    if (!isRecord(r)) return bad('page');
    return { userId: str(r['user_id']) ?? bad('user id'), atMs: time(r['at']) ?? bad('page at') };
  });
  const n = isRecord(raw['names']) ? raw['names'] : {};
  return { incidents, alerts, pages, checkNames: names(n['checks']), userNames: names(n['users']), previousAvailable: raw['previous_available'] !== false };
}

export function createHttpAnalyticsSource(api: Api): AnalyticsSource {
  return {
    load: (range, signal) =>
      api.request({ path: '/analytics/records', query: { from: new Date(range.fromMs).toISOString(), to: new Date(range.toMs).toISOString() }, signal, parse: parseRecords }),
  };
}
