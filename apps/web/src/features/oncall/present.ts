import { DAY } from '@dozor/core/oncall';
import type { Restriction } from '@dozor/core/oncall';
import type { Locale } from '../../app/i18n/messages';

/** "5 дек., 10:00" on the wall clock of a zone. */
export function formatInstant(locale: Locale, timeZone: string, ms: number): string {
  return new Intl.DateTimeFormat(locale, { timeZone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
}

/** "30 нояб." of a local day number (days since 1970-01-01; the date has no zone). */
export function formatDay(locale: Locale, day: number): string {
  return new Intl.DateTimeFormat(locale, { timeZone: 'UTC', day: 'numeric', month: 'short' }).format(day * DAY);
}

/** "Пн 30": short weekday and day of month of a local day number. */
export function formatDayHead(locale: Locale, day: number): string {
  const f = (o: Intl.DateTimeFormatOptions): string => new Intl.DateTimeFormat(locale, { timeZone: 'UTC', ...o }).format(day * DAY);
  return `${f({ weekday: 'short' })} ${f({ day: 'numeric' })}`;
}

/** Long weekday of an ISO weekday 1..7 (1 = Monday); 2024-01-01 was a Monday. */
export function weekdayName(locale: Locale, isoDow: number, style: 'short' | 'long' = 'short'): string {
  return new Intl.DateTimeFormat(locale, { timeZone: 'UTC', weekday: style }).format(Date.UTC(2024, 0, isoDow));
}

/** Offset label of a zone at an instant, "GMT+3". */
export function zoneOffsetLabel(locale: Locale, timeZone: string, ms: number): string {
  return new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: 'shortOffset' }).formatToParts(ms).find((p) => p.type === 'timeZoneName')?.value ?? timeZone;
}

/** "HH:MM" or "HH:MM:SS" to "HH:MM". */
export const clockShort = (t: string): string => t.slice(0, 5);

export function criticalWindow(r: Restriction): { readonly from: string; readonly to: string } {
  return { from: clockShort(r.from), to: clockShort(r.to) };
}
