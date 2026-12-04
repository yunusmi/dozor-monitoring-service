import type { AlertSeverity } from './desktop';

/**
 * Pure parts of the desktop alerts (M13): what the shell reads of the open incidents, which of them are new, the tab title counter and
 * the tab icon. The component is DesktopAlerts.tsx.
 *
 * ASSUMED (one place to change): the shell reads `GET /incidents?status=triggered&limit=WATCH_LIMIT` for the whole company (no `env`:
 * the server applies env_scope), newest first. Only the fields below are read, by hand (the app foundation does not load the incident
 * schemas, which stay in the lazy chunk of features/incidents); an item without them is skipped, never shown half-read.
 */
export const WATCH_LIMIT = 100;
/** More new incidents at once than this are announced by one summary notification, not one each (an outage must not flood the desktop). */
export const MAX_SEPARATE_ALERTS = 3;
/** Remembered incident ids; past this the memory starts over from the current page (an id that already left the page is not new). */
export const MAX_SEEN = 2000;

export interface WatchedIncident {
  readonly id: string;
  readonly number: number;
  readonly envId: string | null;
  readonly severity: AlertSeverity;
  readonly title: string;
}

const TITLE_MAX = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readItem(raw: unknown): WatchedIncident | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const { id, number, env_id: envId, severity, title, status } = r;
  // ids are UUIDs (contract Incident.id); anything else goes into a URL and a notification tag, so it is dropped
  if (typeof id !== 'string' || !UUID.test(id)) return null;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) return null;
  if (severity !== 'warning' && severity !== 'critical') return null;
  if (typeof title !== 'string' || title.trim() === '') return null;
  // the request asks for triggered ones; anything else that comes back is not an alert
  if (status !== undefined && status !== 'triggered') return null;
  return { id, number, envId: typeof envId === 'string' ? envId : null, severity, title: title.slice(0, TITLE_MAX) };
}

/** A page `{ items: [...] }`. Not a page at all is an error (the query keeps the last good data); unreadable items are skipped. */
export function readTriggeredPage(raw: unknown): WatchedIncident[] {
  if (typeof raw !== 'object' || raw === null || !('items' in raw) || !Array.isArray(raw.items)) throw new TypeError('incidents: the answer has no items');
  const out: WatchedIncident[] = [];
  for (const item of raw.items as unknown[]) {
    const read = readItem(item);
    if (read !== null) out.push(read);
  }
  return out;
}

/**
 * Which incidents are new since the last look. The first look (`seen` null) is the baseline: what was already open when the alerts
 * started (a page load, the start of a shift, the switch turned on) is not announced.
 */
export function newArrivals(seen: ReadonlySet<string> | null, items: readonly WatchedIncident[]): { seen: Set<string>; fresh: WatchedIncident[] } {
  if (seen === null) return { seen: new Set(items.map((i) => i.id)), fresh: [] };
  const fresh = items.filter((i) => !seen.has(i.id));
  const next = seen.size + fresh.length > MAX_SEEN ? new Set(items.map((i) => i.id)) : new Set([...seen, ...fresh.map((i) => i.id)]);
  return { seen: next, fresh };
}

const COUNTER = /^\(\d+\+?\) /;

/** "(1) Dozor": the counter of the M13 mockup in front of the page title; at most "(99+)". Zero gives the plain title. */
export function counterTitle(title: string, count: number): string {
  const base = title.replace(COUNTER, '');
  if (!(count > 0)) return base;
  return `(${count > 99 ? '99+' : String(Math.floor(count))}) ${base}`;
}

export interface IconColors {
  /** The mark of a problem: the accent token. */
  readonly accent: string;
  /** The quiet mark: a neutral token. */
  readonly quiet: string;
}

/** Only a value read from a token may go into the icon; anything that is not a plain colour falls back to currentColor. */
function safeColor(value: string): string {
  const v = value.trim();
  return /^(#[0-9a-fA-F]{3,8}|rgba?\([0-9.,%\s/]+\)|hsla?\([0-9.,%\sdeg/]+\)|oklch\([0-9.,%\s/]+\))$/.test(v) ? v : 'currentColor';
}

const EYE = 'M16 7C8.5 7 3 16 3 16s5.5 9 13 9 13-9 13-9-5.5-9-13-9zm0 4.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9z';

/**
 * The tab icon as a data URL (the CSP allows `img-src data:`). The eye of the brand; `alert` is the M13 notification mark: the eye in
 * the accent inside an accent outline. The quiet one is the neutral eye.
 */
export function tabIconUrl(alert: boolean, colors: IconColors): string {
  const color = safeColor(alert ? colors.accent : colors.quiet);
  const frame = alert ? `<rect x="1" y="1" width="30" height="30" rx="8" fill="none" stroke="${color}" stroke-width="2"/>` : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${frame}<path fill-rule="evenodd" fill="${color}" d="${EYE}"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
