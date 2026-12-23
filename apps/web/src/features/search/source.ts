import { SEARCH_QUERY_MAX } from '@dozor/contracts/search';
import type { useApi } from '../../app/public';
import type { messages } from './messages';

/**
 * X6 reads GET /search of the API (T-393, contract `@dozor/contracts/search` `searchGet`):
 *
 *   GET {path}?q=<text>&env=<environment id, omitted = every environment the member may see>&limit=<n>
 *   200 {"items": [{"type": "service"|"incident"|"check"|"schedule", "id", "title", "env_id", "env_name", "service_id", "service_name",
 *                   "number", "status"}], "truncated": false}
 *
 * The company is chosen the way every other call chooses it (X-Dozor-Org of useApi, Q-46). The server applies role and env_scope: the
 * client never filters entities by role, it only shows what came back. An unknown `type` (a newer server) is dropped, not shown blindly.
 * The server sends data, not words: the row is labelled here from it (an incident as "INC-147 <title>", the quiet column from the
 * environment and the service of a check). A `hint` text is still read when a source sends one (the fakes of tests and previews).
 */
export const SEARCH_KINDS = ['service', 'incident', 'check', 'schedule'] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];
export const INCIDENT_STATUSES = ['triggered', 'acknowledged', 'resolved'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export interface SearchHit {
  readonly kind: SearchKind;
  readonly id: string;
  readonly title: string;
  /** Second, quiet column of a row ("production", "gateway · production"). */
  readonly hint: string | null;
  /** The service of a check: its page lists the check (a check has no page of its own). Absent or null for the other kinds. */
  readonly serviceId?: string | null;
  /** The environment of the hit; null for a schedule and an object in no environment. */
  readonly envId?: string | null;
  /** The state of an incident (X6: «открыт»); absent or null for the other kinds and for a status this client does not know. */
  readonly status?: IncidentStatus | null;
}

export interface SearchRequest {
  readonly query: string;
  /** null: every environment the member may see. */
  readonly envId: string | null;
  readonly signal: AbortSignal;
}

/** Where results come from. The page takes it as a parameter, so tests and previews bring a fake and the app brings the HTTP one. */
export interface SearchSource {
  search(request: SearchRequest): Promise<readonly SearchHit[]>;
}

export const SEARCH_LIMIT = 20;
export const DEFAULT_SEARCH_PATH = '/search';
const TEXT_MAX = 200;
const HINT_SEPARATOR = ' · ';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isKind(v: unknown): v is SearchKind {
  return (SEARCH_KINDS as readonly unknown[]).includes(v);
}

function statusOf(v: unknown): IncidentStatus | null {
  return INCIDENT_STATUSES.find((s) => s === v) ?? null;
}

/** A non-empty string cut to `TEXT_MAX`, else null. */
function textOf(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.slice(0, TEXT_MAX) : null;
}

/** An incident number as the server sends it: a whole number from 1. */
function numberOf(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 ? v : null;
}

/** The quiet column: a sent `hint` wins; else the service of a check and the environment, as far as they came. */
function hintOf(kind: SearchKind, row: Record<string, unknown>): string | null {
  if (typeof row['hint'] === 'string') return textOf(row['hint']);
  const parts = [kind === 'check' ? textOf(row['service_name']) : null, textOf(row['env_name'])].filter((p): p is string => p !== null);
  return parts.length === 0 ? null : parts.join(HINT_SEPARATOR).slice(0, TEXT_MAX);
}

/** Tolerant reading: a malformed row is skipped, a body that is not `{items: []}` is an error (shown with a retry). */
export function parseSearchResponse(raw: unknown): SearchHit[] {
  if (!isRecord(raw) || !Array.isArray(raw['items'])) throw new TypeError('search: the answer has no items');
  const hits: SearchHit[] = [];
  const items = raw['items'] as unknown[];
  // the limit is the server's promise, not a thing to trust: stop reading instead of walking an arbitrarily long list
  for (let i = 0; i < items.length && hits.length < SEARCH_LIMIT; i += 1) {
    const row = items[i];
    if (!isRecord(row)) continue;
    const { type, id, title } = row;
    if (!isKind(type) || typeof id !== 'string' || id === '' || typeof title !== 'string' || title === '') continue;
    const number = type === 'incident' ? numberOf(row['number']) : null;
    hits.push({
      kind: type,
      id,
      title: (number === null ? title : `INC-${String(number)} ${title}`).slice(0, TEXT_MAX),
      hint: hintOf(type, row),
      serviceId: type === 'check' ? textOf(row['service_id']) : null,
      envId: textOf(row['env_id']),
      status: type === 'incident' ? statusOf(row['status']) : null,
    });
  }
  return hits.slice(0, SEARCH_LIMIT);
}

type MessageKey = Parameters<ReturnType<typeof messages.useT>>[0];

/** The message of an incident status in the quiet column (X6: «открыт»). */
export const STATUS_MESSAGE: Readonly<Record<IncidentStatus, MessageKey>> = {
  triggered: 'statusTriggered',
  acknowledged: 'statusAcknowledged',
  resolved: 'statusResolved',
};

/**
 * The quiet column as shown: the status of an incident first («открыт · production»), then the hint of the source. `statusLabel` words
 * a status in the language of the interface (the caller's translation of STATUS_MESSAGE).
 */
export function shownHint(hit: SearchHit, statusLabel: (status: IncidentStatus) => string): string | null {
  const status = hit.kind === 'incident' && hit.status !== undefined && hit.status !== null ? statusLabel(hit.status) : null;
  const parts = [status, hit.hint].filter((p): p is string => p !== null && p !== '');
  return parts.length === 0 ? null : parts.join(HINT_SEPARATOR).slice(0, TEXT_MAX);
}

/**
 * The text as the server takes it: at most SEARCH_QUERY_MAX UTF-16 units (a longer one would be refused with 400 and show the failure
 * state), cut before a surrogate pair rather than through it (a lone half is refused too).
 */
export function queryText(query: string): string {
  if (query.length <= SEARCH_QUERY_MAX) return query;
  const cut = query.slice(0, SEARCH_QUERY_MAX);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

export function createHttpSearchSource(api: ReturnType<typeof useApi>, path: string = DEFAULT_SEARCH_PATH): SearchSource {
  return {
    search: ({ query, envId, signal }) =>
      api.request({ path, query: { q: queryText(query), env: envId ?? undefined, limit: SEARCH_LIMIT }, signal, parse: parseSearchResponse }),
  };
}

/**
 * Where a hit leads: registered routes a viewer may open. A service and an incident have pages of their own. A check has none: it opens
 * the page of its service (the S3 tab "Эндпоинты" lists its checks), or the list of every check (G1) when the service is not known (an
 * older answer). A schedule opens the on-call page (it has no address per schedule yet).
 */
export function hitPath(hit: SearchHit): string {
  const id = encodeURIComponent(hit.id);
  switch (hit.kind) {
    case 'service': return `/services/${id}`;
    case 'incident': return `/incidents/${id}`;
    case 'check': return hit.serviceId === undefined || hit.serviceId === null || hit.serviceId === '' ? '/settings/checks' : `/services/${encodeURIComponent(hit.serviceId)}`;
    case 'schedule': return '/oncall';
  }
}
