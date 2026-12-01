// Incident analytics (mockup I2) for a period and a previous period. No division by zero: an empty set gives
// null, never 0 and never NaN.

import { addDays, dayNumber, firstDayOfMonthIndex, localDayExists, localTime, monthIndex, startOfLocalDay } from './day.ts';
import type { DayKey } from './day.ts';
import { assertArray, assertBoolean, assertFinite, assertObject, invalid, SloError } from './errors.ts';

export interface IncidentRecord {
  readonly id: string;
  readonly checkId: string;
  readonly severity: 'warning' | 'critical';
  readonly startedAtMs: number;
  readonly ackedAtMs: number | null;
  /** Who acknowledged; null when nobody did. */
  readonly ackedBy: string | null;
  readonly resolvedAtMs: number | null;
  /** Raised during planned works. */
  readonly maintenance: boolean;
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

export interface Period {
  readonly fromMs: number;
  readonly toMs: number;
}

/**
 * How the previous period is found. explicit: given. same_length: the span of equal length right before (for
 * rolling periods like "30d"). local_days / local_months: the period must start and end at local midnight (months:
 * on the 1st); the previous one has the same number of local calendar days / months, so a DST week still compares
 * with a whole week and March with February.
 */
export type PreviousPeriodSpec =
  | { readonly kind: 'explicit'; readonly fromMs: number; readonly toMs: number }
  | { readonly kind: 'same_length' }
  | { readonly kind: 'local_days' }
  | { readonly kind: 'local_months' };

export interface AnalyticsInput {
  readonly incidents: readonly IncidentRecord[];
  readonly alerts: readonly AlertRecord[];
  readonly pages: readonly PageRecord[];
  /** Half-open period [fromMs, toMs). */
  readonly period: Period;
  readonly previous: PreviousPeriodSpec;
  /** IANA zone used for "per day" and for night. */
  readonly timeZone: string;
  /** Night in local minutes of the day (0..1439), [from, to), may wrap midnight (22:00 = 1320 to 08:30 = 510). Equal values are rejected. */
  readonly night: { readonly fromMinuteOfDay: number; readonly toMinuteOfDay: number };
  /** A check is noisy at this many alerts or more in the period; `limit` caps the list. */
  readonly noisy: { readonly minAlerts: number; readonly limit: number };
  /** Q-37: whether incidents raised during maintenance count in the count, MTTA, MTTR and per-day numbers. */
  readonly maintenanceIncidents: 'include' | 'exclude';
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

export interface MttaByUser {
  readonly userId: string;
  readonly acked: number;
  /** Mean ms from start to acknowledge. */
  readonly mtta: number;
}

export interface Analytics {
  readonly previousPeriod: Period;
  readonly count: Comparison;
  /** Mean time to acknowledge, ms. Incidents never acknowledged are not part of the mean. */
  readonly mtta: Comparison;
  /** Mean time to resolve, ms. */
  readonly mttr: Comparison;
  readonly mttaByUser: MttaByUser[];
  /** Local days of the period that exist in the zone, with zeros for quiet days. */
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

function inRange(ms: number, p: Period): boolean {
  return ms >= p.fromMs && ms < p.toMs;
}

const MAX_PERIOD_MS = 3660 * 86_400_000;

function assertPeriod(p: Period, name: string): void {
  assertObject(p, name);
  assertFinite(p.fromMs, `${name}.fromMs`);
  assertFinite(p.toMs, `${name}.toMs`);
  if (p.toMs <= p.fromMs) throw invalid(`${name} must be a non-empty range`);
  if (p.toMs - p.fromMs > MAX_PERIOD_MS) throw invalid(`${name} must not be longer than 3660 days`);
}

/** The period the comparison is made against. See PreviousPeriodSpec. */
export function previousPeriod(period: Period, timeZone: string, spec: PreviousPeriodSpec): Period {
  assertPeriod(period, 'period');
  assertObject(spec, 'previous');
  if (spec.kind !== 'explicit' && spec.kind !== 'same_length' && spec.kind !== 'local_days' && spec.kind !== 'local_months') {
    throw invalid('unknown kind of the previous period');
  }
  if (spec.kind === 'explicit') {
    const p = { fromMs: spec.fromMs, toMs: spec.toMs };
    assertPeriod(p, 'previous');
    if (p.toMs > period.fromMs) throw invalid('previous period must end before the period starts');
    return p;
  }
  if (spec.kind === 'same_length') return { fromMs: period.fromMs - (period.toMs - period.fromMs), toMs: period.fromMs };
  const fromDay = localTime(period.fromMs, timeZone).day;
  const toDay = localTime(period.toMs, timeZone).day;
  const aligned = (day: DayKey, ms: number): boolean => startOfLocalDay(day, timeZone) === ms;
  if (!aligned(fromDay, period.fromMs) || !aligned(toDay, period.toMs)) {
    throw new SloError('unaligned_period', 'period must start and end at local midnight');
  }
  if (spec.kind === 'local_days') {
    const n = dayNumber(toDay) - dayNumber(fromDay);
    return { fromMs: startOfLocalDay(addDays(fromDay, -n), timeZone), toMs: period.fromMs };
  }
  const first = (d: DayKey): boolean => d.endsWith('-01');
  if (!first(fromDay) || !first(toDay)) throw new SloError('unaligned_period', 'period must start and end on the 1st of a month');
  const n = monthIndex(toDay) - monthIndex(fromDay);
  return { fromMs: startOfLocalDay(firstDayOfMonthIndex(monthIndex(fromDay) - n), timeZone), toMs: period.fromMs };
}

interface Stats {
  readonly count: number;
  readonly mtta: number | null;
  readonly mttr: number | null;
}

function validateIncident(i: IncidentRecord): void {
  assertObject(i, 'incident');
  // undefined must not silently mean "not raised during maintenance"
  assertBoolean(i.maintenance, 'incident.maintenance');
  if (i.ackedBy !== null && typeof i.ackedBy !== 'string') throw invalid('ackedBy must be a string or null');
  if (i.severity !== 'warning' && i.severity !== 'critical') throw new SloError('unknown_severity', `unknown severity ${String(i.severity)}`);
  assertFinite(i.startedAtMs, 'startedAtMs');
  if (i.ackedAtMs !== null) assertFinite(i.ackedAtMs, 'ackedAtMs');
  if (i.resolvedAtMs !== null) assertFinite(i.resolvedAtMs, 'resolvedAtMs');
}

// an end before the start is bad data: left out of the mean rather than dragging it down
function duration(end: number | null, i: IncidentRecord): number[] {
  return end !== null && end >= i.startedAtMs ? [end - i.startedAtMs] : [];
}

function incidentStats(own: readonly IncidentRecord[]): Stats {
  return {
    count: own.length,
    mtta: mean(own.flatMap((i) => duration(i.ackedAtMs, i))),
    mttr: mean(own.flatMap((i) => duration(i.resolvedAtMs, i))),
  };
}

function isNight(minuteOfDay: number, from: number, to: number): boolean {
  return from < to ? minuteOfDay >= from && minuteOfDay < to : minuteOfDay >= from || minuteOfDay < to;
}

export function computeAnalytics(input: AnalyticsInput): Analytics {
  const { period, timeZone, night, noisy } = input;
  const prevPeriod = previousPeriod(period, timeZone, input.previous);
  assertObject(night, 'night');
  assertObject(noisy, 'noisy');
  assertArray(input.incidents, 'incidents');
  assertArray(input.alerts, 'alerts');
  assertArray(input.pages, 'pages');
  const minuteOk = (m: number): boolean => Number.isInteger(m) && m >= 0 && m <= 1439;
  if (!minuteOk(night.fromMinuteOfDay) || !minuteOk(night.toMinuteOfDay) || night.fromMinuteOfDay === night.toMinuteOfDay) {
    throw invalid('night minutes must be integers in 0..1439 and differ');
  }
  if (!Number.isInteger(noisy.minAlerts) || noisy.minAlerts < 1 || !Number.isInteger(noisy.limit) || noisy.limit < 0) {
    throw invalid('noisy.minAlerts must be >= 1 and noisy.limit >= 0');
  }
  if (input.maintenanceIncidents !== 'include' && input.maintenanceIncidents !== 'exclude') {
    throw invalid('maintenanceIncidents must be include or exclude');
  }
  for (const i of input.incidents) validateIncident(i);
  for (const a of input.alerts) {
    assertObject(a, 'alert');
    assertFinite(a.atMs, 'alert.atMs');
    assertBoolean(a.suppressed, 'alert.suppressed');
  }
  for (const p of input.pages) {
    assertObject(p, 'page');
    assertFinite(p.atMs, 'page.atMs');
  }

  const counted = input.incidents.filter((i) => input.maintenanceIncidents === 'include' || !i.maintenance);
  const ownNow = counted.filter((i) => inRange(i.startedAtMs, period));
  const cur = incidentStats(ownNow);
  const prev = incidentStats(counted.filter((i) => inRange(i.startedAtMs, prevPeriod)));

  const ackedBy = new Map<string, number[]>();
  for (const i of ownNow) {
    const d = duration(i.ackedAtMs, i)[0];
    if (i.ackedBy !== null && d !== undefined) ackedBy.set(i.ackedBy, [...(ackedBy.get(i.ackedBy) ?? []), d]);
  }
  const mttaByUser = [...ackedBy]
    .map(([userId, ds]) => ({ userId, acked: ds.length, mtta: mean(ds) ?? 0 }))
    .sort((a, b) => b.acked - a.acked || (a.userId < b.userId ? -1 : 1));

  // incidents per local day: every day of the period that exists is present, quiet ones with zeros
  const firstDay = localTime(period.fromMs, timeZone).day;
  const lastDay = localTime(period.toMs - 1, timeZone).day;
  const perDayMap = new Map<DayKey, { warning: number; critical: number }>();
  for (let n = dayNumber(firstDay); n <= dayNumber(lastDay); n++) {
    const d = addDays(firstDay, n - dayNumber(firstDay));
    if (localDayExists(d, timeZone)) perDayMap.set(d, { warning: 0, critical: 0 });
  }
  for (const i of ownNow) {
    const slot = perDayMap.get(localTime(i.startedAtMs, timeZone).day);
    if (slot) slot[i.severity]++;
  }

  const byCheck = new Map<string, { alerts: number; suppressed: number }>();
  let suppressedAlerts = 0;
  for (const a of input.alerts) {
    if (!inRange(a.atMs, period)) continue;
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
    if (!inRange(p.atMs, period)) continue;
    const row = byUser.get(p.userId) ?? { pages: 0, nightPages: 0 };
    row.pages++;
    if (isNight(localTime(p.atMs, timeZone).minuteOfDay, night.fromMinuteOfDay, night.toMinuteOfDay)) row.nightPages++;
    byUser.set(p.userId, row);
  }
  const onCallLoad = [...byUser]
    .map(([userId, r]) => ({ userId, pages: r.pages, nightPages: r.nightPages, nightShare: r.nightPages / r.pages }))
    .sort((a, b) => b.pages - a.pages || (a.userId < b.userId ? -1 : 1));

  return {
    previousPeriod: prevPeriod,
    count: compare(cur.count, prev.count),
    mtta: compare(cur.mtta, prev.mtta),
    mttr: compare(cur.mttr, prev.mttr),
    mttaByUser,
    perDay: [...perDayMap].map(([day, v]) => ({ day, warning: v.warning, critical: v.critical })),
    suppressedAlerts,
    noisyChecks,
    onCallLoad,
  };
}
