import { queryKey } from '../api/keys';
import type { useApi } from '../services';
import type { AlertSeverity } from './desktop';

/**
 * What the shell reads of the open incidents, shared by the desktop alerts (M13, DesktopAlerts.tsx) and the incident card (T-559,
 * incident-card/): ONE query (`watchKey`), so both parts cost one request per incident event. The live connection invalidates it
 * (resource `incidents`, app/api/invalidation.ts). Lives in the lazy chunk of shell/live.tsx, not in the first download.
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
  /** ISO time; null when the answer had none readable. */
  readonly startedAt: string | null;
  /** Opened by a person: its title is free text, not "<service> · <kind>". */
  readonly manual: boolean;
}

const TITLE_MAX = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
export const readTime = (value: unknown): string | null => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null);

function readItem(raw: unknown): WatchedIncident | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const { id, number, env_id: envId, severity, title, status } = r;
  // ids are UUIDs (contract Incident.id); anything else goes into a URL and a notification tag, so it is dropped
  if (!isUuid(id)) return null;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) return null;
  if (severity !== 'warning' && severity !== 'critical') return null;
  if (typeof title !== 'string' || title.trim() === '') return null;
  // the request asks for triggered ones; anything else that comes back is not an alert
  if (status !== undefined && status !== 'triggered') return null;
  return { id, number, envId: typeof envId === 'string' ? envId : null, severity, title: title.slice(0, TITLE_MAX), startedAt: readTime(r['started_at']), manual: r['manual'] === true };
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

export const watchKey = (orgId: string) => queryKey({ orgId, envId: null }, 'incidents', 'watch');

export function fetchWatch(api: ReturnType<typeof useApi>, signal: AbortSignal): Promise<WatchedIncident[]> {
  return api.request({ path: '/incidents', query: { status: 'triggered', limit: WATCH_LIMIT }, signal, parse: readTriggeredPage });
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
