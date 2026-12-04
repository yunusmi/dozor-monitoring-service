import { AnalyticsRecords as RecordsContract } from '@dozor/contracts/analytics';
import { toClient } from '@dozor/contracts/common';
import type { AlertRecord, IncidentRecord, PageRecord } from '@dozor/core/slo';
import { str, time, type Api } from '../slo/shared';

/**
 * I2 reads raw records and lets `@dozor/core/slo` (`computeAnalytics`) do every count, mean, delta and per-day split.
 * Contract (T-153, `packages/contracts/src/analytics`):
 *
 *   GET /analytics/records?from=<iso>&to=<iso>   (from = start of the PREVIOUS period, to = end of the current one; at most 800 days)
 *   200 {incidents[{id, check_id|null, severity, started_at, acked_at|null, acked_by|null, resolved_at|null, maintenance}],
 *        alerts[{check_id, at, suppressed}], pages[{user_id, at}] | null, names{checks, users}, previous_available}
 *
 * `pages` is null while the service keeps no record of who was paged (the notifier is a later task): the on-call load is then shown as
 * "not recorded yet", never as an empty table. A row that does not read fails the whole answer (a dropped incident would skew every
 * number). The days of this screen are local days of the company's zone (core). The server applies role and env_scope: the client
 * never filters by role.
 */
export interface AnalyticsRecords {
  readonly incidents: readonly IncidentRecord[];
  readonly alerts: readonly AlertRecord[];
  /** null: who was paged is not recorded (yet). */
  readonly pages: readonly PageRecord[] | null;
  readonly checkNames: ReadonlyMap<string, string>;
  readonly userNames: ReadonlyMap<string, string>;
  readonly previousAvailable: boolean;
}

export interface AnalyticsSource {
  load(range: { fromMs: number; toMs: number }, signal: AbortSignal): Promise<AnalyticsRecords>;
}

const bad = (what: string): never => { throw new TypeError(`analytics: unreadable ${what}`); };
const CLIENT_RECORDS = toClient(RecordsContract);

function nullableTime(v: string | null, what: string): number | null {
  return v === null ? null : (time(v) ?? bad(what));
}

function names(raw: Readonly<Record<string, string>>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, name] of Object.entries(raw)) if (name !== '') out.set(id, name);
  return out;
}

export function parseRecords(raw: unknown): AnalyticsRecords {
  const parsed = CLIENT_RECORDS.safeParse(raw);
  if (!parsed.success) return bad('answer');
  const r = parsed.data;
  const incidents = r.incidents.map((i): IncidentRecord => {
    const severity = i.severity;
    if (severity !== 'warning' && severity !== 'critical') return bad('severity');
    return {
      id: str(i.id) ?? bad('incident id'),
      // an incident of an agent has no check; core does not read it for incidents
      checkId: i.check_id ?? '',
      severity,
      startedAtMs: time(i.started_at) ?? bad('started_at'),
      ackedAtMs: nullableTime(i.acked_at, 'acked_at'),
      ackedBy: i.acked_by === null ? null : (str(i.acked_by) ?? bad('acked_by')),
      resolvedAtMs: nullableTime(i.resolved_at, 'resolved_at'),
      maintenance: i.maintenance,
    };
  });
  const alerts = r.alerts.map((a): AlertRecord => ({ checkId: str(a.check_id) ?? bad('check id'), atMs: time(a.at) ?? bad('alert at'), suppressed: a.suppressed }));
  const pages = r.pages === null ? null : r.pages.map((pg): PageRecord => ({ userId: str(pg.user_id) ?? bad('user id'), atMs: time(pg.at) ?? bad('page at') }));
  return { incidents, alerts, pages, checkNames: names(r.names.checks), userNames: names(r.names.users), previousAvailable: r.previous_available };
}

export function createHttpAnalyticsSource(api: Api): AnalyticsSource {
  return {
    load: (range, signal) =>
      api.request({ path: '/analytics/records', query: { from: new Date(range.fromMs).toISOString(), to: new Date(range.toMs).toISOString() }, signal, parse: parseRecords }),
  };
}
