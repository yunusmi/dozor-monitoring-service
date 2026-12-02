import type { Locale } from './messages';

export function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Which time zone dates are shown in. The product has not decided whether the profile or the company zone wins
 * (open question), so the policy is an explicit option of the provider. An invalid zone is skipped, never thrown.
 */
export type TimeZonePolicy = 'profile-first' | 'company-first';

export function resolveTimeZone(policy: TimeZonePolicy, profile: string | null | undefined, company: string | null | undefined): string {
  const order = policy === 'profile-first' ? [profile, company] : [company, profile];
  for (const zone of order) if (typeof zone === 'string' && zone !== '' && isValidTimeZone(zone)) return zone;
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export type DateInput = Date | number | string;

export interface Formatters {
  readonly locale: Locale;
  readonly timeZone: string;
  date(value: DateInput, options?: Intl.DateTimeFormatOptions): string;
  time(value: DateInput): string;
  dateTime(value: DateInput): string;
  number(value: number, options?: Intl.NumberFormatOptions): string;
  /** "3 минуты назад" / "in 3 minutes"; `now` is injectable for tests. */
  relative(value: DateInput, now?: Date): string;
}

function toDate(value: DateInput): Date {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw new RangeError('invalid date');
  return d;
}

export function createFormatters(locale: Locale, timeZone: string): Formatters {
  const cache = new Map<string, Intl.DateTimeFormat>();
  const dtf = (options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat => {
    const key = JSON.stringify(options);
    let f = cache.get(key);
    if (!f) {
      f = new Intl.DateTimeFormat(locale, { timeZone, ...options });
      cache.set(key, f);
    }
    return f;
  };
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  return {
    locale,
    timeZone,
    date: (v, o) => dtf(o ?? { day: 'numeric', month: 'short', year: 'numeric' }).format(toDate(v)),
    time: (v) => dtf({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(toDate(v)),
    dateTime: (v) => dtf({ day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(toDate(v)),
    number: (v, o) => new Intl.NumberFormat(locale, o).format(v),
    relative(value, now = new Date()) {
      const seconds = Math.round((toDate(value).getTime() - now.getTime()) / 1000);
      const abs = Math.abs(seconds);
      if (abs < 60) return rtf.format(seconds, 'second');
      if (abs < 3600) return rtf.format(Math.round(seconds / 60), 'minute');
      if (abs < 86_400) return rtf.format(Math.round(seconds / 3600), 'hour');
      return rtf.format(Math.round(seconds / 86_400), 'day');
    },
  };
}
