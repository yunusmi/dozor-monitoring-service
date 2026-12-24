import { instantToWall, wallToInstant } from './time';

/**
 * A prefilled form from a link: `/maintenance?service=<id>&hours=<n>`. The ⌘K palette (X6, «Тишина для {name} на 1 час») sends it.
 * The page opens the form with the service ticked and the window from now; the member still saves it, nothing is created by the link.
 * Anything else in the address is ignored: a bad value gives no form at all, a service the member does not see gives a form with no service.
 */
export interface MaintenancePreset {
  /** Ticked only if it is one of the services the form lists (the member's own list); otherwise nothing is ticked. */
  readonly serviceId: string;
  readonly hours: number;
}

/** The durations a link may ask for. The palette sends 1; anything else is refused (no form). */
export const PRESET_HOURS: readonly number[] = [1];
/** Longer than any service id the API gives; a longer value is refused. */
const MAX_SERVICE_ID = 128;

export const PRESET_PARAMS = ['service', 'hours'] as const;

/** Does the address carry any preset parameter (well formed or not)? Then the page cleans the address. */
export function hasPresetParams(search: unknown): boolean {
  return typeof search === 'object' && search !== null && PRESET_PARAMS.some((k) => k in search);
}

function readHours(raw: unknown): number | null {
  // the router gives `hours=1` as a number and a quoted `"1"` as a string; both mean 1
  let n: number;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string' && /^[0-9]{1,2}$/.test(raw)) n = Number(raw);
  else return null;
  return Number.isInteger(n) && PRESET_HOURS.includes(n) ? n : null;
}

/** The preset of the parsed search of the address, or null when it is missing or malformed (fail closed: no form). */
export function readPreset(search: unknown): MaintenancePreset | null {
  if (typeof search !== 'object' || search === null) return null;
  const service: unknown = 'service' in search ? search.service : undefined;
  const hours = readHours('hours' in search ? search.hours : undefined);
  if (typeof service !== 'string' || service === '' || service.length > MAX_SERVICE_ID || service.trim() !== service) return null;
  if (hours === null) return null;
  return { serviceId: service, hours };
}

/** Why the prefilled window is shorter than asked: the end of the date, or a clock change the form cannot express; null: not cut. */
export type PresetCut = 'day' | 'clock' | null;

export interface PresetWall {
  readonly date: string;
  readonly from: string;
  readonly to: string;
  readonly cut: PresetCut;
}

const MINUTE = 60_000;

/**
 * Does the form save exactly `ms` when it holds the wall time of `ms`, on `date`? Not past the date, and not in the second pass of a
 * repeated hour (fall back): the form reads such a time as its first pass, an hour earlier.
 */
function expressible(ms: number, timeZone: string, date: string): boolean {
  const w = instantToWall(ms, timeZone);
  return w.date === date && wallToInstant(w.date, w.time, timeZone) === ms;
}

/**
 * The form's date and times for a window from now (to the minute) lasting `hours`, in `timeZone`. What the form will save is exactly
 * a part of now..now+hours: the form plans within one date (its note says so) and holds wall times, so the window starts at the first
 * minute it can express and ends at the last one; `cut` says why it is shorter. A window that cannot be expressed at all (now is 23:59)
 * is empty (from = to) and cut by the day; the member sees the notice and the times before saving.
 */
export function presetWall(nowMs: number, hours: number, timeZone: string): PresetWall {
  const start = Math.floor(nowMs / MINUTE) * MINUTE;
  const end = start + hours * 3_600_000;
  const date = instantToWall(start, timeZone).date;
  // both loops are bounded by the minutes of the window (60 per hour)
  let s = start;
  while (s < end && !expressible(s, timeZone, date)) s += MINUTE;
  let e = end;
  while (e > s && !expressible(e, timeZone, date)) e -= MINUTE;
  const cut: PresetCut = s === start && e === end ? null : instantToWall(end, timeZone).date !== date ? 'day' : 'clock';
  if (e <= s) {
    const at = instantToWall(Math.min(s, end), timeZone).time;
    return { date, from: at, to: at, cut };
  }
  return { date, from: instantToWall(s, timeZone).time, to: instantToWall(e, timeZone).time, cut };
}

/**
 * Did the cut leave nothing of the window (now is 23:59, or 02:59 of the first pass of a fall-back night)? Only an empty window has
 * from = to: any other has at least a minute between two times the form can express, and those differ on one date.
 */
export function presetLeftNothing(w: PresetWall): boolean {
  return w.cut !== null && w.from === w.to;
}
