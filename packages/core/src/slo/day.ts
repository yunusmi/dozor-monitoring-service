// Calendar days as plain 'YYYY-MM-DD' strings and integer day numbers (days since 1970-01-01).
// Civil-date arithmetic is done by hand: no Date objects, so no clock and no local-zone surprises.

export type DayKey = string;

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

// Howard Hinnant's days_from_civil.
function daysFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(z0: number): { y: number; m: number; d: number } {
  const z = z0 + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return { y: yoe + era * 400 + (m <= 2 ? 1 : 0), m, d };
}

export function dayNumber(day: DayKey): number {
  const match = DAY_RE.exec(day);
  if (!match) throw new RangeError(`invalid day "${day}", expected YYYY-MM-DD`);
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const n = daysFromCivil(y, m, d);
  const back = civilFromDays(n);
  if (back.y !== y || back.m !== m || back.d !== d) throw new RangeError(`invalid day "${day}"`);
  return n;
}

export function dayKey(n: number): DayKey {
  const { y, m, d } = civilFromDays(n);
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function addDays(day: DayKey, delta: number): DayKey {
  return dayKey(dayNumber(day) + delta);
}

/** 0 = Sunday ... 6 = Saturday. */
export function weekdayOf(day: DayKey): number {
  return (((dayNumber(day) + 4) % 7) + 7) % 7;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    // throws RangeError on an unknown zone
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Local calendar day and hour (0..23) of an instant in an IANA time zone. */
export function localDayHour(ms: number, timeZone: string): { day: DayKey; hour: number } {
  if (!Number.isFinite(ms)) throw new RangeError('timestamp must be finite');
  const parts = formatterFor(timeZone).formatToParts(ms);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  const hour = get('hour');
  return { day: dayKey(daysFromCivil(get('year'), get('month'), get('day'))), hour: hour === 24 ? 0 : hour };
}
