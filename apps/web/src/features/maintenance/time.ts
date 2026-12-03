import { wallClockMs, zoneOffsetMs } from '@dozor/core/time';

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^(\d{2}):(\d{2})$/;

/**
 * A date and a time typed in the time zone of the company to the instant (ms). null for a malformed value or a time that does not
 * exist on that day (the hour skipped by a clock change). An hour that happens twice is read as its first occurrence.
 */
export function wallToInstant(date: string, time: string, timeZone: string): number | null {
  const d = DATE.exec(date);
  const t = TIME.exec(time);
  if (d === null || t === null) return null;
  const [y, mo, da, h, mi] = [Number(d[1]), Number(d[2]), Number(d[3]), Number(t[1]), Number(t[2])];
  if (mo < 1 || mo > 12 || da < 1 || da > 31 || h > 23 || mi > 59) return null;
  const wall = Date.UTC(y, mo - 1, da, h, mi);
  if (new Date(wall).getUTCDate() !== da) return null;
  try {
    // two rounds: the offset at the guess may differ from the offset at the answer around a clock change
    let guess = wall - zoneOffsetMs(wall, timeZone);
    guess = wall - zoneOffsetMs(guess, timeZone);
    // take the earlier of two readings when the hour repeats
    const earlier = guess - 3_600_000;
    if (wallClockMs(earlier, timeZone) === wall) guess = earlier;
    return wallClockMs(guess, timeZone) === wall ? guess : null;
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
