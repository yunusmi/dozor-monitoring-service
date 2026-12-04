// The answer of GET /analytics from the rows of a period. Every count, mean and list is made by computeAnalytics of @dozor/core/slo;
// this file only builds its input and maps its output to the contract.
import { computeAnalytics, type AlertRecord, type IncidentRecord } from '@dozor/core/slo';
import type { Analytics } from '@dozor/contracts/analytics';
import type { z } from 'zod';
import type { AlertRow, IncidentRow } from './store.ts';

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
// Only the per-person pages and the per-day split use the zone and the night, and neither is part of this answer.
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
 * - count, mtta, mttr: incidents started in the period (core; mtta/mttr in seconds, null without an acknowledged/resolved one);
 * - suppressed, noisy_checks: grouped alerts first seen in the period, one per check and incident (core noisyChecks: `count` is the
 *   number of such alerts);
 * - oncall_load: incidents acknowledged per person (core mttaByUser). Who was paged is not stored anywhere yet, so this is the load
 *   by acknowledgement; `minutes` is not given (see the report of T-149).
 */
export function analyticsOf(nowMs: number, days: number, incidents: readonly IncidentRow[], alerts: readonly AlertRow[]): z.input<typeof Analytics> {
  const result = computeAnalytics({
    incidents: incidents.map(incidentRecord),
    alerts: alerts.map(alertRecord),
    pages: [],
    period: periodOf(nowMs, days),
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
    oncall_load: result.mttaByUser.slice(0, MAX_LOAD).map((u) => ({ user_id: u.userId, incidents: u.acked })),
  };
}
