// Dates, durations and percentages of the public page. Days of the public API are UTC days (Q-108: the page has no time zone yet), so
// every time on the page is shown in UTC and says so.
import { INTL_LOCALE, t, type Locale } from '../i18n';

const TIME_ZONE = 'UTC';

const cached = new Map<string, Intl.DateTimeFormat>();
function dateFormat(locale: Locale, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale}:${JSON.stringify(options)}`;
  let format = cached.get(key);
  if (format === undefined) {
    format = new Intl.DateTimeFormat(INTL_LOCALE[locale], { timeZone: TIME_ZONE, ...options });
    cached.set(key, format);
  }
  return format;
}

/** A `YYYY-MM-DD` day or an ISO timestamp as a Date (a bare day is midnight UTC). */
export function toDate(value: string): Date {
  return new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
}

/** `YYYY-MM-DD` of a moment in UTC. */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** "03:14" / "3:14 AM" (EN5). */
export function formatTime(value: string, locale: Locale): string {
  const options: Intl.DateTimeFormatOptions = locale === 'ru' ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : { hour: 'numeric', minute: '2-digit' };
  return dateFormat(locale, options).format(toDate(value));
}

/** "18 нояб" / "Nov 18" (the mockup drops the abbreviation dot). */
export function formatDay(value: string, locale: Locale): string {
  return dateFormat(locale, { day: 'numeric', month: 'short' })
    .format(toDate(value))
    .replace(/\.(?=\s|$)/g, '');
}

/** "18 нояб, 03:14 UTC" / "Nov 18, 3:14 AM UTC". */
export function formatDayTime(value: string, locale: Locale): string {
  return t(locale, 'time.utc', { time: `${formatDay(value, locale)}, ${formatTime(value, locale)}` });
}

/** "42 мин", "1 ч 5 мин", "2 д 3 ч" / "42 min", "1 h 5 min", "2 d 3 h". */
export function formatDuration(ms: number, locale: Locale): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return t(locale, 'duration.lessThanMinute');
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(t(locale, 'duration.days', { n: days }));
  if (hours > 0) parts.push(t(locale, 'duration.hours', { n: hours }));
  if (days === 0 && rest > 0) parts.push(t(locale, 'duration.minutes', { n: rest }));
  return parts.join(' ');
}

/** "99,71%" / "99.71%": cut (not rounded) to 2 decimals, so 99.999 never reads as 100%. */
export function formatPercent(value: number, locale: Locale): string {
  const cut = Math.floor(value * 100) / 100;
  return `${new Intl.NumberFormat(INTL_LOCALE[locale], { maximumFractionDigits: 2 }).format(cut)}%`;
}
