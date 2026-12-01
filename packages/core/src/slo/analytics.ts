// Incident analytics (mockup I2) for a period and the period just before it. No division by zero: an empty set
// gives null, never 0 and never NaN.

import { addDays, dayNumber, localDayHour } from './day.ts';
import type { DayKey } from './day.ts';

export interface IncidentRecord {
  readonly id: string;
  readonly checkId: string;
  readonly severity: 'warning' | 'critical';
  readonly startedAtMs: number;
  readonly ackedAtMs: number | null;
  readonly resolvedAtMs: number | null;
}

export interface AlertRecord {
  readonly checkId: string;
  readonly atMs: number;
  /** Folded into another incident or silenced by maintenance. */
  readonly suppressed: boolean;
}

export interface PageRecord {
  readonly userId: string;
  readonly atMs: number;
}

export interface AnalyticsInput {
  readonly incidents: readonly IncidentRecord[];
  readonly alerts: readonly AlertRecord[];
  readonly pages: readonly PageRecord[];
  /** Half-open period [fromMs, toMs). */
  readonly period: { readonly fromMs: number; readonly toMs: number };
  /** IANA zone used for "per day" and for night hours. */
  readonly timeZone: string;
  /** Night in local hours, [fromHour, toHour), may wrap midnight (22 and 8). Equal values are rejected. */
  readonly night: { readonly fromHour: number; readonly toHour: number };
  /** A check is noisy at this many alerts or more in the period; `limit` caps the list. */
  readonly noisy: { readonly minAlerts: number; readonly limit: number };
}

export interface Comparison {
  readonly current: number | null;
  readonly previous: number | null;
  /** current - previous; null when either side is missing. */
  readonly delta: number | null;
  /** delta / previous; null when previous is missing or 0. */
  readonly deltaShare: number | null;
}

export interface DayBySeverity {
  readonly day: DayKey;
  readonly warning: number;
  readonly critical: number;
}

export interface NoisyCheck {
  readonly checkId: string;
  readonly alerts: number;
  readonly suppressed: number;
}

export interface OnCallLoad {
  readonly userId: string;
  readonly pages: number;
  readonly nightPages: number;
  readonly nightShare: number;
}

export interface Analytics {
  readonly count: Comparison;
  /** Mean time to acknowledge, ms. Incidents never acknowledged are not part of the mean. */
  readonly mtta: Comparison;
  /** Mean time to resolve, ms. */
  readonly mttr: Comparison;
  readonly perDay: DayBySeverity[];
  readonly suppressedAlerts: number;
  readonly noisyChecks: NoisyCheck[];
  readonly onCallLoad: OnCallLoad[];
}

function compare(current: number | null, previous: number | null): Comparison {
  const delta = current === null || previous === null ? null : current - previous;
  return { current, previous, delta, deltaShare: delta === null || !previous ? null : delta / previous };
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function inRange(ms: number, fromMs: number, toMs: number): boolean {
  return ms >= fromMs && ms < toMs;
}

interface Stats {
  readonly count: number;
  readonly mtta: number | null;
  readonly mttr: number | null;
}

function incidentStats(incidents: readonly IncidentRecord[], fromMs: number, toMs: number): Stats {
  const own = incidents.filter((i) => inRange(i.startedAtMs, fromMs, toMs));
  // an end before the start is bad data: left out of the mean rather than dragging it down
  const dur = (end: number | null, i: IncidentRecord): number[] => (end !== null && end >= i.startedAtMs ? [end - i.startedAtMs] : []);
  return {
    count: own.length,
    mtta: mean(own.flatMap((i) => dur(i.ackedAtMs, i))),
    mttr: mean(own.flatMap((i) => dur(i.resolvedAtMs, i))),
  };
}

function isNight(hour: number, fromHour: number, toHour: number): boolean {
  return fromHour < toHour ? hour >= fromHour && hour < toHour : hour >= fromHour || hour < toHour;
}

export function computeAnalytics(input: AnalyticsInput): Analytics {
  const { period, timeZone, night, noisy } = input;
  const { fromMs, toMs } = period;
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) throw new RangeError('period must be a non-empty range');
  const hourOk = (h: number): boolean => Number.isInteger(h) && h >= 0 && h <= 23;
  if (!hourOk(night.fromHour) || !hourOk(night.toHour) || night.fromHour === night.toHour) {
    throw new RangeError('night hours must be integers in 0..23 and differ');
  }
  if (!Number.isInteger(noisy.minAlerts) || noisy.minAlerts < 1 || !Number.isInteger(noisy.limit) || noisy.limit < 0) {
    throw new RangeError('noisy.minAlerts must be >= 1 and noisy.limit >= 0');
  }
  const prevFrom = fromMs - (toMs - fromMs);
  const cur = incidentStats(input.incidents, fromMs, toMs);
  const prev = incidentStats(input.incidents, prevFrom, fromMs);

  // incidents per local day: every day of the period is present, empty ones with zeros
  const firstDay = localDayHour(fromMs, timeZone).day;
  const lastDay = localDayHour(toMs - 1, timeZone).day;
  const perDayMap = new Map<DayKey, { warning: number; critical: number }>();
  for (let n = dayNumber(firstDay), end = dayNumber(lastDay); n <= end; n++) {
    perDayMap.set(addDays(firstDay, n - dayNumber(firstDay)), { warning: 0, critical: 0 });
  }
  for (const i of input.incidents) {
    if (!inRange(i.startedAtMs, fromMs, toMs)) continue;
    const slot = perDayMap.get(localDayHour(i.startedAtMs, timeZone).day);
    if (slot) slot[i.severity]++;
  }

  const byCheck = new Map<string, { alerts: number; suppressed: number }>();
  let suppressedAlerts = 0;
  for (const a of input.alerts) {
    if (!inRange(a.atMs, fromMs, toMs)) continue;
    const row = byCheck.get(a.checkId) ?? { alerts: 0, suppressed: 0 };
    row.alerts++;
    if (a.suppressed) {
      row.suppressed++;
      suppressedAlerts++;
    }
    byCheck.set(a.checkId, row);
  }
  const noisyChecks = [...byCheck]
    .filter(([, r]) => r.alerts >= noisy.minAlerts)
    .map(([checkId, r]) => ({ checkId, alerts: r.alerts, suppressed: r.suppressed }))
    .sort((a, b) => b.alerts - a.alerts || (a.checkId < b.checkId ? -1 : 1))
    .slice(0, noisy.limit);

  const byUser = new Map<string, { pages: number; nightPages: number }>();
  for (const p of input.pages) {
    if (!inRange(p.atMs, fromMs, toMs)) continue;
    const row = byUser.get(p.userId) ?? { pages: 0, nightPages: 0 };
    row.pages++;
    if (isNight(localDayHour(p.atMs, timeZone).hour, night.fromHour, night.toHour)) row.nightPages++;
    byUser.set(p.userId, row);
  }
  const onCallLoad = [...byUser]
    .map(([userId, r]) => ({ userId, pages: r.pages, nightPages: r.nightPages, nightShare: r.nightPages / r.pages }))
    .sort((a, b) => b.pages - a.pages || (a.userId < b.userId ? -1 : 1));

  return {
    count: compare(cur.count, prev.count),
    mtta: compare(cur.mtta, prev.mtta),
    mttr: compare(cur.mttr, prev.mttr),
    perDay: [...perDayMap].map(([day, v]) => ({ day, warning: v.warning, critical: v.critical })),
    suppressedAlerts,
    noisyChecks,
    onCallLoad,
  };
}
