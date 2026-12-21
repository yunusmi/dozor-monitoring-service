// GET /search (X6, the ⌘K palette and the /search page; T-393): services, incidents, checks and schedules of the company of the request
// whose name or title contains the typed text, case-insensitively. The server applies role and environment scope; the client shows what
// comes back. A hit carries what the client needs to open it (the service of a check) and to label it (environment, incident number and
// status) as data, never as text of the interface: the client words and translates it.
import { z } from 'zod';
import { IncidentStatus, NONE, Name, USER, Uuid, defineEndpoint, list, qInt, text } from '../common/index.ts';

/** The kinds of hit, in the order the answer lists them (and the palette shows its groups). */
export const SEARCH_KINDS = ['service', 'incident', 'check', 'schedule'] as const;
export const SearchKind = z.enum(SEARCH_KINDS);
export type SearchKind = z.infer<typeof SearchKind>;

/** Longest text searched for, in UTF-16 units (before the server trims it). */
export const SEARCH_QUERY_MAX = 100;
/** Hits of one answer at most (`limit`), and its default (the palette asks for 20). */
export const SEARCH_MAX_LIMIT = 50;
export const SEARCH_DEFAULT_LIMIT = 20;
/** Hits of one kind at most, whatever `limit` is: one kind never pushes the others out of a short answer. */
export const SEARCH_PER_KIND = 10;
/** Longest title of a hit (an incident title is the longest stored one). */
export const SEARCH_TITLE_MAX = 300;

export const SearchQuery = z.strictObject({
  /** The text, matched as a substring of names and titles without regard to case; blank is refused, edges are trimmed by the server. */
  q: text(SEARCH_QUERY_MAX, 1),
  /**
   * Only hits of this environment (services, checks, incidents); schedules belong to the whole company and are searched anyway. An
   * environment the caller does not see (outside the scope, archived, of another company, unknown) gives no hit of those kinds.
   * Omitted: every environment the caller sees.
   */
  env: Uuid.optional(),
  limit: qInt(1, SEARCH_MAX_LIMIT).default(SEARCH_DEFAULT_LIMIT),
});

/**
 * One hit. A service or a check found in several environments the caller sees comes once per environment (X6: "gateway production",
 * "gateway staging"); one that is in none of them yet comes once with `env_id` null (only a caller of every environment sees such).
 * - `title`: the service name, the incident title, the label of the check (`GET /health`, a check has no name), the schedule name.
 * - `env_id`, `env_name`: the environment of the hit; null for a schedule and for an object in no environment. `env_name` is null
 *   for an environment that is archived (an incident of it is still found by a caller of every environment, as in GET /incidents).
 * - `service_id`, `service_name`: the service of a check (its page lists the check); null for the other kinds.
 * - `number`, `status`: of an incident (INC-147, open or not); null for the other kinds.
 */
export const SearchHit = z.object({
  type: SearchKind,
  id: Uuid,
  title: text(SEARCH_TITLE_MAX, 1),
  env_id: Uuid.nullable(),
  env_name: Name.nullable(),
  service_id: Uuid.nullable(),
  service_name: Name.nullable(),
  number: z.int().min(1).nullable(),
  status: IncidentStatus.nullable(),
});
export type SearchHit = z.infer<typeof SearchHit>;

/**
 * Hits grouped by kind in the order of SEARCH_KINDS; inside a kind the best first (a title that starts with the text, then by name;
 * an incident whose number is the text first, then open ones, then the newest). `truncated`: there may be more hits than these (a kind
 * or the answer was cut, or a part of a long history was not searched): type more letters.
 */
export const SearchResult = z.object({
  items: list(SearchHit, SEARCH_MAX_LIMIT),
  truncated: z.boolean(),
});
export type SearchResult = z.infer<typeof SearchResult>;

/** Search (X6). A viewer and up; a member limited to some environments finds only what lies in them (Q-51). */
export const searchGet = defineEndpoint({
  ...NONE,
  id: 'search.get',
  action: 'services.view',
  method: 'GET',
  path: '/api/v1/search',
  auth: USER,
  query: SearchQuery,
  response: SearchResult,
  summary: 'Search services, incidents, checks and schedules',
});

export const endpoints = [searchGet] as const;
