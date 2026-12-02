import type { useApi } from '../../app/public';

/**
 * The search API does not exist yet (Q-46). ASSUMED shape, one place to change when the backend decides:
 *
 *   GET {path}?q=<text>&env=<environment id, omitted = every environment the member may see>&limit=<n>
 *   200 {"items": [{"type": "service"|"incident"|"check"|"schedule", "id": "<id>", "title": "gateway", "hint": "production · 1 эндпоинт падает"}]}
 *
 * The company is chosen the way every other call chooses it (Q-46 item 4). The server applies role and env_scope: the client
 * never filters entities by role, it only shows what came back. An unknown `type` (a newer server) is dropped, not shown blindly.
 */
export const SEARCH_KINDS = ['service', 'incident', 'check', 'schedule'] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

export interface SearchHit {
  readonly kind: SearchKind;
  readonly id: string;
  readonly title: string;
  /** Second, quiet column of a row ("production · 1 эндпоинт падает", "открыт"). */
  readonly hint: string | null;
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

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isKind(v: unknown): v is SearchKind {
  return (SEARCH_KINDS as readonly unknown[]).includes(v);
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
    const { type, id, title, hint } = row;
    if (!isKind(type) || typeof id !== 'string' || id === '' || typeof title !== 'string' || title === '') continue;
    hits.push({ kind: type, id, title: title.slice(0, 200), hint: typeof hint === 'string' && hint !== '' ? hint.slice(0, 200) : null });
  }
  return hits.slice(0, SEARCH_LIMIT);
}

export function createHttpSearchSource(api: ReturnType<typeof useApi>, path: string = DEFAULT_SEARCH_PATH): SearchSource {
  return {
    search: ({ query, envId, signal }) =>
      api.request({ path, query: { q: query, env: envId ?? undefined, limit: SEARCH_LIMIT }, signal, parse: parseSearchResponse }),
  };
}

/** Where a hit leads. Assumed route paths of the other features (services, incidents, checks, schedules). */
export function hitPath(hit: SearchHit): string {
  const id = encodeURIComponent(hit.id);
  switch (hit.kind) {
    case 'service': return `/services/${id}`;
    case 'incident': return `/incidents/${id}`;
    case 'check': return `/checks/${id}`;
    case 'schedule': return `/schedules/${id}`;
  }
}
