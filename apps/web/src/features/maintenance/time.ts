import { wallClockMs, zoneOffsetMs } from '@dozor/core/time';

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^(\d{2}):(\d{2})$/;

/**
 * LIMITATION: the form takes ONE date and two times, so a window must start and end on the same local date; one that runs past midnight is
 * planned as two windows (the dialog says so).
 *
 * A date and a time typed in the time zone of the company to the instant (ms). null for a malformed value or a time that does not
 * exist on that day (the hour skipped by a clock change). A time that happens twice (clocks set back, by 30 min or 1 h) is read as its first occurrence.
 */
export function wallToInstant(date: string, time: string, timeZone: string): number | null {
  const d = DATE.exec(date);
  const t = TIME.exec(time);
  if (d === null || t === null) return null;
  const [y, mo, da, h, mi] = [Number(d[1]), Number(d[2]), Number(d[3]), Number(t[1]), Number(t[2])];
  if (mo < 1 || mo > 12 || da < 1 || da > 31 || h > 23 || mi > 59) return null;
  const wall = Date.UTC(y, mo - 1, da, h, mi);
  if (new Date(wall).getUTCDate() !== da) return null;
  return wallMsToInstant(wall, timeZone);
}

/** The same for a wall clock already in ms (as `wallClockMs` gives it); null when the zone never reads it. */
export function wallMsToInstant(wall: number, timeZone: string): number | null {
  try {
    // Every instant that reads as `wall` in the zone is `wall - offset` for the offset in force at that time. Around a clock change the
    // offsets of the day before and the day after bracket all the offsets of the day (any size of shift: 30 min, 1 h), so each of them is
    // tried and kept when the zone really reads `wall` at the result. None: the time was skipped. Two: it repeats, the first one wins.
    const day = 86_400_000;
    const offsets = new Set([zoneOffsetMs(wall - day, timeZone), zoneOffsetMs(wall, timeZone), zoneOffsetMs(wall + day, timeZone)]);
    const hits = [...offsets].map((o) => wall - o).filter((c) => wallClockMs(c, timeZone) === wall);
    return hits.length === 0 ? null : Math.min(...hits);
  } catch {
    return null;
  }
}

const two = (n: number): string => String(n).padStart(2, '0');

/** The instant as `YYYY-MM-DD` and `HH:MM` of the zone (the values of the form fields). */
export function instantToWall(ms: number, timeZone: string): { date: string; time: string } {
  const w = new Date(wallClockMs(ms, timeZone));
  return { date: `${String(w.getUTCFullYear())}-${two(w.getUTCMonth() + 1)}-${two(w.getUTCDate())}`, time: `${two(w.getUTCHours())}:${two(w.getUTCMinutes())}` };
}

const WEEK_MS = 7 * 86_400_000;

/**
 * The instant `weeks` whole weeks after `ms` at the SAME local wall time of the zone (a clock change does not move it). When that wall time
 * does not exist (it falls in the skipped hour) the offset BEFORE the change is taken (read a day earlier: `wall` is not an instant), so the result is the first real instant after the gap.
 */
export function addLocalWeeks(ms: number, weeks: number, timeZone: string): number {
  const wall = wallClockMs(ms, timeZone) + weeks * WEEK_MS;
  return wallMsToInstant(wall, timeZone) ?? wall - zoneOffsetMs(wall - 86_400_000, timeZone);
}
