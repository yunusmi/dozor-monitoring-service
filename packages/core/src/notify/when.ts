// Times and durations of a message as a person reads them (T-557, DZ-41): "сегодня в 14:12", "вчера в 09:05", "2 января в 14:12",
// "14 минут". In the zone of the recipient (a company channel: the zone of the company); a zone the runtime does not know gives UTC.
// Fixed words, no Intl month names (they differ between runtimes). Pure: the current instant is an argument.
import type { TextLocale } from './builtin.ts';
import { addDays, isValidInstant, isValidTimeZone, localParts } from './tz.ts';

const MONTHS: Readonly<Record<TextLocale, readonly string[]>> = {
  ru: ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'],
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
};

/** The first zone of the list the runtime knows, else UTC. */
export function zoneOr(...zones: readonly (string | null | undefined)[]): string {
  for (const zone of zones) if (typeof zone === 'string' && zone !== '' && isValidTimeZone(zone)) return zone;
  return 'UTC';
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** The wall clock of the instant in the zone: "14:12". */
export function clockOf(ms: number, timeZone: string): string {
  const p = localParts(ms, zoneOr(timeZone));
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** The date of the instant in the zone, without the time: "2 января" / "January 2", with the year when it is not the year of `nowMs`. */
export function dateOf(ms: number, nowMs: number, timeZone: string, locale: TextLocale): string {
  const zone = zoneOr(timeZone);
  const p = localParts(ms, zone);
  const year = isValidInstant(nowMs) && localParts(nowMs, zone).year === p.year ? '' : String(p.year);
  const month = MONTHS[locale][p.month - 1] ?? '';
  if (locale === 'ru') return year === '' ? `${p.day} ${month}` : `${p.day} ${month} ${year}`;
  return year === '' ? `${month} ${p.day}` : `${month} ${p.day}, ${year}`;
}

/** The instant as a person says it, relative to `nowMs`: "сегодня в 14:12", "вчера в 14:12", "2 января в 14:12" (en alike). */
export function whenOf(ms: number, nowMs: number, timeZone: string, locale: TextLocale): string {
  const zone = zoneOr(timeZone);
  const clock = clockOf(ms, zone);
  const at = locale === 'ru' ? 'в' : 'at';
  if (isValidInstant(nowMs)) {
    const p = localParts(ms, zone);
    const n = localParts(nowMs, zone);
    const same = (d: { year: number; month: number; day: number }): boolean => d.year === p.year && d.month === p.month && d.day === p.day;
    if (same(n)) return locale === 'ru' ? `сегодня в ${clock}` : `today at ${clock}`;
    if (same(addDays(n, -1))) return locale === 'ru' ? `вчера в ${clock}` : `yesterday at ${clock}`;
  }
  return `${dateOf(ms, nowMs, zone, locale)} ${at} ${clock}`;
}

/** The Russian word for the number: one (1, 21), few (2-4, 22-24), many (0, 5-20, 25...). */
export function ruPlural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

const count = (n: number, locale: TextLocale, ru: readonly [string, string, string], en: readonly [string, string]): string =>
  `${n} ${locale === 'ru' ? ruPlural(n, ...ru) : n === 1 ? en[0] : en[1]}`;

/** A length of time: "14 минут", "2 часа 5 минут", "3 дня" (en alike); at least one minute. */
export function durationOf(ms: number, locale: TextLocale): string {
  const minutes = Math.max(1, Math.round((Number.isFinite(ms) ? ms : 0) / 60_000));
  const minute = (n: number): string => count(n, locale, ['минуту', 'минуты', 'минут'], ['minute', 'minutes']);
  if (minutes < 60) return minute(minutes);
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    const hour = count(hours, locale, ['час', 'часа', 'часов'], ['hour', 'hours']);
    const rest = minutes % 60;
    return rest === 0 ? hour : `${hour} ${minute(rest)}`;
  }
  return count(Math.floor(hours / 24), locale, ['день', 'дня', 'дней'], ['day', 'days']);
}
