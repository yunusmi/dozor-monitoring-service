import { instantToWall } from './time';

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

/** Latest wall time of a day the form accepts (the form plans within one date). */
export const LAST_MINUTE = '23:59';

/**
 * The form's date and times for a window from `nowMs` lasting `hours`, in `timeZone`, to the minute. The form plans within one date
 * (its note says so), so a window that would cross midnight ends at 23:59 of today; the member sees it before saving.
 */
export function presetWall(nowMs: number, hours: number, timeZone: string): { date: string; from: string; to: string } {
  const start = instantToWall(nowMs, timeZone);
  const end = instantToWall(nowMs + hours * 3_600_000, timeZone);
  return { date: start.date, from: start.time, to: end.date === start.date ? end.time : LAST_MINUTE };
}
