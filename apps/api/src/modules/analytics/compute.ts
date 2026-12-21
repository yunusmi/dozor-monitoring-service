// The answer of GET /analytics from the rows of a period. Every count, mean and list is made by computeAnalytics of @dozor/core/slo;
// this file only builds its input and maps its output to the contract.
import { computeAnalytics, type AlertRecord, type IncidentRecord, type PageRecord } from '@dozor/core/slo';
import type { Analytics, AnalyticsRecords } from '@dozor/contracts/analytics';
import type { z } from 'zod';
import type { AlertRow, IncidentRow, PageRow } from './store.ts';

export const DAY_MS = 86_400_000;
/**
 * Parameters core has no default for (Q-37 open), the same as the web screen I2 assumed (T-081): a check is noisy from 3 alerts on,
 * incidents raised during maintenance are not counted in count, MTTA and MTTR.
 */
export const NOISY_MIN_ALERTS = 3;
export const MAINTENANCE_INCIDENTS = 'exclude' as const;
/** Lists of the contract. */
const MAX_NOISY = 100;
const MAX_LOAD = 1000;
// Only the night pages and the per-day split use the zone and the night, and neither is part of this answer.
const ZONE = 'UTC';
const NIGHT = { fromMinuteOfDay: 22 * 60, toMinuteOfDay: 8 * 60 };

/** `30d` of the contract to days (the contract keeps it within 1..400). */
export function periodDays(period: string): number {
  const days = Number.parseInt(period, 10);
  if (!Number.isInteger(days) || days < 1) throw new RangeError('analytics: bad period');
  return days;
}

export function periodOf(nowMs: number, days: number): { fromMs: number; toMs: number } {
  return { fromMs: nowMs - days * DAY_MS, toMs: nowMs };
}

const msOrNull = (date: Date | null): number | null => (date === null ? null : date.getTime());

function incidentRecord(row: IncidentRow): IncidentRecord {
  return {
    id: row.id,
    // An incident of an agent has no check; core does not read the id of a check of an incident.
    checkId: row.rootCheckId ?? '',
    severity: row.severity,
    startedAtMs: row.startedAt.getTime(),
    ackedAtMs: msOrNull(row.ackedAt),
    ackedBy: row.ackedBy,
    resolvedAtMs: msOrNull(row.resolvedAt),
    maintenance: row.maintenance,
  };
}

function alertRecord(row: AlertRow): AlertRecord {
  return { checkId: row.checkId, atMs: row.firstAt.getTime(), suppressed: row.suppressed };
}

/**
 * The pages core counts for oncall_load.incidents (T-380, owner 2026-12-21): one per person and incident, the earliest page of the
 * person about that incident within the period, so core's per-person `pages` is the number of distinct incidents they were paged about.
 */
export function firstPagePerIncident(pages: readonly PageRow[], period: { fromMs: number; toMs: number }): PageRecord[] {
  const first = new Map<string, PageRecord>();
  for (const page of pages) {
    const atMs = page.at.getTime();
    if (!(atMs >= period.fromMs && atMs < period.toMs)) continue;
    const key = `${page.userId} ${page.incidentId}`;
    const known = first.get(key);
    if (known === undefined || atMs < known.atMs) first.set(key, { userId: page.userId, atMs });
  }
  return [...first.values()];
}

/**
 * - count, mtta, mttr: incidents started in the period (core; mtta/mttr in seconds, null without an acknowledged/resolved one);
 * - suppressed, noisy_checks: grouped alerts first seen in the period, one per check and incident (core noisyChecks: `count` is the
 *   number of such alerts);
 * - oncall_load: the load by pages (T-380): per person paged in the period (incident_pages, written by the notifier's fan-out), `incidents`
 *   is the number of distinct incidents they were paged about (a repeat or an escalation step of the same incident is not counted again);
 *   most first (core onCallLoad order). `minutes` is left out: nothing records the time spent. The raw pages are in /analytics/records;
 * - acks_by_user: incidents acknowledged per person and their MTTA in seconds (core mttaByUser).
 */
export function analyticsOf(
  nowMs: number,
  days: number,
  incidents: readonly IncidentRow[],
  alerts: readonly AlertRow[],
  pages: readonly PageRow[],
): z.input<typeof Analytics> {
  const period = periodOf(nowMs, days);
  const result = computeAnalytics({
    incidents: incidents.map(incidentRecord),
    alerts: alerts.map(alertRecord),
    pages: firstPagePerIncident(pages, period),
    period,
    previous: { kind: 'same_length' },
    timeZone: ZONE,
    night: NIGHT,
    noisy: { minAlerts: NOISY_MIN_ALERTS, limit: MAX_NOISY },
    maintenanceIncidents: MAINTENANCE_INCIDENTS,
  });
  return {
    count: result.count.current ?? 0,
    mtta: result.mtta.current === null ? null : result.mtta.current / 1000,
    mttr: result.mttr.current === null ? null : result.mttr.current / 1000,
    suppressed: result.suppressedAlerts,
    noisy_checks: result.noisyChecks.map((n) => ({ check_id: n.checkId, count: n.alerts })),
    oncall_load: result.onCallLoad.slice(0, MAX_LOAD).map((u) => ({ user_id: u.userId, incidents: u.pages })),
    acks_by_user: result.mttaByUser.slice(0, MAX_LOAD).map((u) => ({ user_id: u.userId, acked: u.acked, mtta: u.mtta / 1000 })),
  };
}

/** What the service keeps (Q-62): a range that starts earlier has no complete previous period. */
export const KEPT_DAYS = 400;

const iso = (date: Date | null): string | null => (date === null ? null : date.toISOString());

/**
 * The answer of GET /analytics/records: the rows as they are (the client computes with core), the names they mention, and whether
 * `from` is within what is kept. `pages`: every page of the range as it is, one per person and message (T-380), so the screen counts
 * pages and night pages itself.
 */
export function recordsOf(
  nowMs: number,
  fromMs: number,
  incidents: readonly IncidentRow[],
  alerts: readonly AlertRow[],
  pages: readonly PageRow[],
  checkNames: ReadonlyMap<string, string>,
  userNames: ReadonlyMap<string, string>,
): z.input<typeof AnalyticsRecords> {
  return {
    incidents: incidents.map((i) => ({
      id: i.id,
      check_id: i.rootCheckId,
      severity: i.severity,
      started_at: i.startedAt.toISOString(),
      acked_at: iso(i.ackedAt),
      acked_by: i.ackedBy,
      resolved_at: iso(i.resolvedAt),
      maintenance: i.maintenance,
    })),
    alerts: alerts.map((a) => ({ check_id: a.checkId, at: a.firstAt.toISOString(), suppressed: a.suppressed })),
    pages: pages.map((p) => ({ user_id: p.userId, at: p.at.toISOString() })),
    names: { checks: Object.fromEntries(checkNames), users: Object.fromEntries(userNames) },
    previous_available: fromMs >= nowMs - KEPT_DAYS * DAY_MS,
  };
}

/** The checks and people the rows mention (each once): who acknowledged, and who was paged. */
export function mentioned(incidents: readonly IncidentRow[], alerts: readonly AlertRow[], pages: readonly PageRow[]): { checkIds: string[]; userIds: string[] } {
  const checks = new Set<string>();
  const users = new Set<string>();
  for (const i of incidents) {
    if (i.rootCheckId !== null) checks.add(i.rootCheckId);
    if (i.ackedBy !== null) users.add(i.ackedBy);
  }
  for (const a of alerts) checks.add(a.checkId);
  for (const p of pages) users.add(p.userId);
  return { checkIds: [...checks], userIds: [...users] };
}
