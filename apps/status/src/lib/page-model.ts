// What the C1 page shows, computed from the public API answers (pure: the Astro components only print it).
// Visual rule of the handoff: healthy is grey and quiet; only problems get the accent (line, outline, glow).
import { MAX_UPTIME_DAYS } from '@dozor/contracts/public';
import { plural, t, type Locale } from '../i18n';
import type { PublicComponent, PublicIncident, PublicState, PublicStatus } from './api';
import { formatDay, formatDayTime, formatDuration, formatPercent, formatTime, toDate, utcDay } from './format';

export type BarKind = 'up' | 'degraded' | 'down' | 'maintenance' | 'none';
/** quiet: operational or maintenance (grey); degraded and problem: the accent ramp. */
export type Tone = 'quiet' | 'degraded' | 'problem';

export interface Bar {
  readonly date: string;
  readonly kind: BarKind;
  /** Hover text: day, state, uptime. */
  readonly label: string;
}

export interface ComponentView {
  readonly id: string;
  readonly name: string;
  readonly state: PublicState;
  readonly stateLabel: string;
  readonly tone: Tone;
  readonly uptime: string;
  readonly bars: readonly Bar[];
  /** Text alternative of the whole bar row. */
  readonly summary: string;
}

export interface BannerView {
  readonly kind: 'incident' | 'maintenance' | 'problem' | 'operational';
  readonly tone: Tone;
  readonly title: string;
  /** "03:14 — message" (C1). */
  readonly body: string | null;
  readonly meta: string | null;
}

export interface MaintenanceView {
  readonly id: string;
  readonly title: string;
  readonly when: string;
  readonly message: string;
}

export interface UpdateView {
  readonly time: string;
  readonly state: string;
  readonly message: string;
}

export interface PastIncidentView {
  readonly id: string;
  readonly title: string;
  /** "18 нояб · 42 мин · решено" (C1). */
  readonly meta: string;
  readonly updates: readonly UpdateView[];
}

/** Interim (Q-108): how many resolved incidents the page lists. */
export const PAST_INCIDENTS_SHOWN = 20;

const PROBLEM_STATES: ReadonlySet<PublicState> = new Set(['degraded', 'partial_outage', 'major_outage']);

export function toneOf(state: PublicState): Tone {
  if (state === 'partial_outage' || state === 'major_outage') return 'problem';
  if (state === 'degraded') return 'degraded';
  return 'quiet';
}

export function dayKind(day: { uptime: number | null; state: PublicState }): BarKind {
  switch (day.state) {
    case 'partial_outage':
    case 'major_outage':
      return 'down';
    case 'degraded':
      return 'degraded';
    case 'maintenance':
      return 'maintenance';
    default:
      return day.uptime === null ? 'none' : 'up';
  }
}

const ms = (value: string): number => toDate(value).getTime();

function addDays(day: string, delta: number): string {
  const date = toDate(day);
  date.setUTCDate(date.getUTCDate() + delta);
  return utcDay(date);
}

/**
 * Exactly 90 bars ending at the API's last day, which is today in the page's time zone (T-274: ahead of or behind UTC); only an
 * empty list falls back to today in UTC. Missing days are "none".
 */
export function barsOf(days: PublicComponent['days'], now: Date, locale: Locale): Bar[] {
  const byDate = new Map(days.map((day) => [day.date, day]));
  const last = days.reduce<string | null>((max, day) => (max === null || day.date > max ? day.date : max), null) ?? utcDay(now);
  const bars: Bar[] = [];
  for (let i = MAX_UPTIME_DAYS - 1; i >= 0; i--) {
    const date = addDays(last, -i);
    const day = byDate.get(date);
    const shown = formatDay(date, locale);
    if (day === undefined) {
      bars.push({ date, kind: 'none', label: t(locale, 'bars.dayNone', { date: shown }) });
      continue;
    }
    const kind = dayKind(day);
    const state = t(locale, `state.${day.state}`);
    const label =
      kind === 'none'
        ? t(locale, 'bars.dayNone', { date: shown })
        : day.uptime === null
          ? t(locale, 'bars.day', { date: shown, state })
          : t(locale, 'bars.dayUptime', { date: shown, state, uptime: formatPercent(day.uptime, locale) });
    bars.push({ date, kind, label });
  }
  return bars;
}

export function barsSummary(bars: readonly Bar[], locale: Locale): string {
  const count = (kind: BarKind): number => bars.filter((bar) => bar.kind === kind).length;
  const parts: string[] = [];
  const down = count('down');
  const degraded = count('degraded');
  const maintenance = count('maintenance');
  if (down > 0) parts.push(t(locale, 'bars.down', { days: plural(locale, 'day', down) }));
  if (degraded > 0) parts.push(t(locale, 'bars.degraded', { days: plural(locale, 'day', degraded) }));
  if (maintenance > 0) parts.push(t(locale, 'bars.maintenance', { days: plural(locale, 'day', maintenance) }));
  return parts.length === 0 ? t(locale, 'bars.summaryClean') : t(locale, 'bars.summary', { list: parts.join(', ') });
}

export function componentView(component: PublicComponent, now: Date, locale: Locale): ComponentView {
  const bars = barsOf(component.days, now, locale);
  return {
    id: component.id,
    name: component.name,
    state: component.state,
    stateLabel: t(locale, `state.${component.state}`),
    tone: toneOf(component.state),
    uptime: component.uptime_90d === null ? t(locale, 'bars.noData') : formatPercent(component.uptime_90d, locale),
    bars,
    summary: barsSummary(bars, locale),
  };
}

function latestUpdate(incident: PublicIncident): PublicIncident['updates'][number] | null {
  let latest: PublicIncident['updates'][number] | null = null;
  for (const update of incident.updates) if (latest === null || ms(update.at) > ms(latest.at)) latest = update;
  return latest;
}

function isActive(window: { starts_at: string; ends_at: string }, now: Date): boolean {
  return toDate(window.starts_at) <= now && now < toDate(window.ends_at);
}

/**
 * The top of C1: one banner per open incident (accent outline and glow), one per maintenance running now (quiet), else the overall
 * state: a quiet "all operational" line, or a problem state the API reports without a published incident.
 */
export function bannersOf(status: PublicStatus, now: Date, locale: Locale): BannerView[] {
  const banners: BannerView[] = [];
  const prefix = PROBLEM_STATES.has(status.state) ? t(locale, `state.${status.state}`) : t(locale, 'banner.incident');
  const open = status.incidents.filter((incident) => incident.resolved_at === null).sort((a, b) => ms(b.started_at) - ms(a.started_at));
  for (const incident of open) {
    const update = latestUpdate(incident);
    banners.push({
      kind: 'incident',
      tone: 'problem',
      title: `${prefix}: ${incident.title}`,
      body: update === null ? t(locale, 'banner.noUpdates') : `${formatTime(update.at, locale)} — ${update.message}`,
      meta: [update === null ? null : t(locale, `update.${update.state}`), t(locale, 'banner.started', { when: formatDayTime(incident.started_at, locale) })]
        .filter((part): part is string => part !== null)
        .join(' · '),
    });
  }
  for (const window of status.maintenance.filter((item) => isActive(item, now))) {
    banners.push({
      kind: 'maintenance',
      tone: 'quiet',
      title: `${t(locale, 'state.maintenance')}: ${window.title}`,
      body: window.message === '' ? null : window.message,
      meta: t(locale, 'banner.maintenanceUntil', { when: formatDayTime(window.ends_at, locale) }),
    });
  }
  if (banners.length > 0) return banners;
  if (status.state === 'operational') return [{ kind: 'operational', tone: 'quiet', title: t(locale, 'overall.operational'), body: null, meta: null }];
  return [{ kind: 'problem', tone: toneOf(status.state), title: t(locale, `state.${status.state}`), body: t(locale, 'overall.noDetails'), meta: null }];
}

/** Maintenance that has not started yet, soonest first. */
export function upcomingMaintenance(status: PublicStatus, now: Date, locale: Locale): MaintenanceView[] {
  return status.maintenance
    .filter((window) => toDate(window.starts_at) > now)
    .sort((a, b) => ms(a.starts_at) - ms(b.starts_at))
    .map((window) => ({
      id: window.id,
      title: window.title,
      when: t(locale, 'maintenance.when', { from: formatDayTime(window.starts_at, locale), to: formatDayTime(window.ends_at, locale) }),
      message: window.message,
    }));
}

/** Resolved incidents, newest first, each with its updates newest first. */
export function pastIncidents(incidents: readonly PublicIncident[], locale: Locale): PastIncidentView[] {
  return incidents
    .filter((incident): incident is PublicIncident & { resolved_at: string } => incident.resolved_at !== null)
    .sort((a, b) => ms(b.started_at) - ms(a.started_at))
    .slice(0, PAST_INCIDENTS_SHOWN)
    .map((incident) => ({
      id: incident.id,
      title: incident.title,
      meta: [
        formatDay(incident.started_at, locale),
        formatDuration(toDate(incident.resolved_at).getTime() - toDate(incident.started_at).getTime(), locale),
        t(locale, 'history.resolved'),
      ].join(' · '),
      updates: [...incident.updates]
        .sort((a, b) => ms(b.at) - ms(a.at))
        .map((update) => ({ time: formatDayTime(update.at, locale), state: t(locale, `update.${update.state}`), message: update.message })),
    }));
}
