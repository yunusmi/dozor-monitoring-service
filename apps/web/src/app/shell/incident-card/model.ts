import { hasRole } from '../../session/types';
import { isUuid, MAX_SEEN, readTime, type WatchedIncident } from '../watch';

/**
 * T-559 (DZ-43, MESSAGES.md "Панель", screen WB1): the pure part of the incident card. What is new, what the one card shows, the
 * service name of a title, the incident as the card reads it. The component is IncidentCards.tsx.
 */

/**
 * The first look is the baseline (what was open before the page loaded is never a card). Later, a NEW critical incident is a card. A
 * new warning is not remembered, so that a warning raised to critical later (a critical alert joining a quiet root) still becomes one.
 */
export function cardArrivals(seen: ReadonlySet<string> | null, items: readonly WatchedIncident[]): { seen: Set<string>; fresh: WatchedIncident[] } {
  if (seen === null) return { seen: new Set(items.map((i) => i.id)), fresh: [] };
  const fresh = items.filter((i) => i.severity === 'critical' && !seen.has(i.id));
  if (fresh.length === 0) return { seen: new Set(seen), fresh };
  const next = seen.size + fresh.length > MAX_SEEN ? new Set(items.map((i) => i.id)) : new Set([...seen, ...fresh.map((i) => i.id)]);
  return { seen: next, fresh };
}

/**
 * The incidents on the ONE card, newest first. One: the card of that incident (it stays when the incident leaves the open list: the
 * card then tells who took it or that it works again). Several: "N went down at once", counting those still open; when one is left it
 * becomes that incident's card, when none, the card goes. Returns `shown` itself when nothing changed.
 */
export function nextShown(shown: readonly WatchedIncident[], fresh: readonly WatchedIncident[], open: readonly WatchedIncident[]): readonly WatchedIncident[] {
  if (fresh.length === 0 && shown.length <= 1) return shown;
  const freshIds = new Set(fresh.map((i) => i.id));
  const merged = [...fresh, ...shown.filter((i) => !freshIds.has(i.id))];
  if (merged.length <= 1) return merged;
  const openIds = new Set(open.map((i) => i.id));
  const still = merged.filter((i) => openIds.has(i.id));
  return still.length === shown.length && still.every((i, n) => i.id === shown[n]?.id) ? shown : still;
}

/**
 * The service of a title the engine wrote (`<service> · <kind>`, worker incidents/engine.ts titleOf). A manual incident or any other
 * title has none: the card then shows the title itself.
 */
export function serviceOf(incident: Pick<WatchedIncident, 'title' | 'manual'>): string | null {
  if (incident.manual) return null;
  const at = incident.title.lastIndexOf(' · ');
  if (at <= 0) return null;
  const service = incident.title.slice(0, at).trim();
  return service === '' ? null : service;
}

/** May this member take (acknowledge) the incident? Mirrors features/incidents/rules.ts: engineer or above, the environment in scope. */
export function canTake(company: { readonly role: string; readonly unrestrictedScope: boolean; readonly environments: readonly { readonly id: string }[] } | null, envId: string | null): boolean {
  if (company === null || !hasRole(company.role, 'engineer')) return false;
  return company.unrestrictedScope || (envId !== null && company.environments.some((e) => e.id === envId));
}

export type CardStatus = 'triggered' | 'acknowledged' | 'resolved';

export interface CardDetail {
  readonly status: CardStatus;
  readonly ackedBy: string | null;
  readonly startedAt: string | null;
  readonly resolvedAt: string | null;
  /** Services grouped into this incident (events `grouped`); undefined when the answer had no events (the answer of ack). */
  readonly grouped: number | undefined;
  /** The failing check and its environment: where the last error is read (source.ts). */
  readonly rootCheckId: string | null;
  readonly envId: string | null;
  /**
   * The incident this one was grouped into, i.e. the failure it depends on (`grouped_into`, core). The API does not send it yet
   * (features/incidents/source.ts item 13, GAP): read when sent, and only then the card says `Похоже, из-за …` (MESSAGES.md:20).
   */
  readonly groupedInto: string | null;
  /** Title and manual mark: the service name of a cause (`serviceOf`). Empty when the answer had none. */
  readonly title: string;
  readonly manual: boolean;
}

function readGrouped(events: unknown, root: unknown): number | undefined {
  const list = Array.isArray(events) ? events : typeof events === 'object' && events !== null && 'items' in events && Array.isArray(events.items) ? (events.items as unknown[]) : null;
  if (list === null) return undefined;
  const services = new Set<string>();
  for (const event of list as unknown[]) {
    if (typeof event !== 'object' || event === null) continue;
    const e = event as { type?: unknown; data?: unknown };
    if (e.type !== 'grouped' || typeof e.data !== 'object' || e.data === null) continue;
    // core writes camelCase; snake_case is read too (features/incidents/source.ts item 13)
    const d = e.data as { serviceId?: unknown; service_id?: unknown };
    const id = d.serviceId ?? d.service_id;
    if (typeof id === 'string' && id !== root) services.add(id);
  }
  return services.size;
}

/** `GET /incidents/{id}` or the answer of ack, by hand (the incident schemas stay in the lazy chunk of features/incidents). */
export function readCardDetail(raw: unknown): CardDetail {
  if (typeof raw !== 'object' || raw === null) throw new TypeError('incident: not an object');
  const r = raw as Record<string, unknown>;
  const status = r['status'];
  if (status !== 'triggered' && status !== 'acknowledged' && status !== 'resolved') throw new TypeError('incident: unknown status');
  return {
    status,
    ackedBy: isUuid(r['acked_by']) ? r['acked_by'] : null,
    startedAt: readTime(r['started_at']),
    resolvedAt: readTime(r['resolved_at']),
    grouped: readGrouped(r['events'], r['root_service_id']),
    rootCheckId: isUuid(r['root_check_id']) ? r['root_check_id'] : null,
    envId: isUuid(r['env_id']) ? r['env_id'] : null,
    groupedInto: isUuid(r['grouped_into']) ? r['grouped_into'] : null,
    title: typeof r['title'] === 'string' ? r['title'].slice(0, 300) : '',
    manual: r['manual'] === true,
  };
}

/** The newest failure of a check, as the card shows it. */
export interface LastFailure {
  /** The stored error text, control and format characters dropped; '' when there is none. */
  readonly error: string;
  readonly status: number | null;
}

const ERROR_MAX = 200;
/** Text from the server shown in one line: control and format (bidi) characters dropped, so it cannot hide or reorder text. */
const clean = (value: string): string => value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, ERROR_MAX);

/**
 * `GET /checks/{id}/results` (`{points}`, newest first): the newest `outcome: fail` point, as the incident page reads it
 * (features/incidents chain.ts lastFailure). `no_data` is not a failure; null when there is none.
 */
export function readLastFailure(raw: unknown): LastFailure | null {
  if (typeof raw !== 'object' || raw === null || !('points' in raw) || !Array.isArray(raw.points)) throw new TypeError('results: no points');
  let best: { at: number; failure: LastFailure } | null = null;
  for (const point of raw.points as unknown[]) {
    if (typeof point !== 'object' || point === null) continue;
    const p = point as { outcome?: unknown; time?: unknown; error?: unknown; status?: unknown };
    const at = typeof p.time === 'string' ? Date.parse(p.time) : Number.NaN;
    if (p.outcome !== 'fail' || Number.isNaN(at) || (best !== null && at <= best.at)) continue;
    const status = typeof p.status === 'number' && Number.isInteger(p.status) && p.status >= 100 && p.status <= 599 ? p.status : null;
    best = { at, failure: { error: typeof p.error === 'string' ? clean(p.error) : '', status } };
  }
  return best?.failure ?? null;
}

/** The status an HTTP check expects (`GET /checks/{id}` config.expect.status: 200, [200, 204] or "2xx"), as words; null otherwise. */
export function readExpectedStatus(raw: unknown): string | null {
  const expect = (raw as { config?: { expect?: { status?: unknown } } } | null)?.config?.expect?.status;
  if (typeof expect === 'number' && Number.isInteger(expect)) return String(expect);
  if (typeof expect === 'string' && /^[1-5]xx$/.test(expect)) return expect;
  if (Array.isArray(expect) && expect.length > 0 && expect.every((n) => typeof n === 'number' && Number.isInteger(n))) return expect.join(', ');
  return null;
}

/** A failure of the status rule (core checks/http.ts writes the text `HTTP <status>`): the card says what came instead of what. */
export function isStatusFailure(failure: LastFailure): failure is LastFailure & { readonly status: number } {
  return failure.status !== null && (failure.error === '' || failure.error === `HTTP ${String(failure.status)}`);
}

/** Members' names by id (`GET /orgs/{org}/members`); a member without a name is left out (the card says "a teammate"). */
export function readMemberNames(raw: unknown): ReadonlyMap<string, string> {
  const list = Array.isArray(raw) ? raw : typeof raw === 'object' && raw !== null && 'items' in raw && Array.isArray(raw.items) ? (raw.items as unknown[]) : [];
  const names = new Map<string, string>();
  for (const item of list as unknown[]) {
    if (typeof item !== 'object' || item === null) continue;
    const m = item as { user_id?: unknown; name?: unknown };
    if (isUuid(m.user_id) && typeof m.name === 'string' && m.name.trim() !== '') names.set(m.user_id, m.name.trim().slice(0, 120));
  }
  return names;
}

/** Whole minutes down, at least 1; null when either time is unknown or they are out of order. */
export function minutesDown(startedAt: string | null, resolvedAt: string | null): number | null {
  if (startedAt === null || resolvedAt === null) return null;
  const ms = Date.parse(resolvedAt) - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return Math.max(1, Math.round(ms / 60_000));
}

/** A card that is not about a failure (yours, taken by somebody else, working again) closes by itself after this long (MESSAGES.md). */
export const CLOSE_AFTER_MS = 8000;
