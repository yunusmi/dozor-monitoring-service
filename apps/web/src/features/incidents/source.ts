import type { useApi } from '../../app/public';
import {
  parseCheckKind,
  parseDetail,
  parseEvent,
  parseIncident,
  parseMembers,
  parsePage,
  parseResultPoints,
  parseServiceGraph,
  type CheckKindValue,
  type CreateBody,
  type IncidentDetailRecord,
  type IncidentEventRecord,
  type IncidentRecord,
  type MemberRecord,
  type ResultPoint,
  type ServiceGraphData,
  type StatusPageState,
} from './contract';

/**
 * The contract (packages/contracts/src/incidents) has the endpoints this screen uses. The parts it leaves open are ASSUMED here, in
 * ONE place, to change when the backend decides:
 *
 *   1. "Open" is two statuses (triggered and acknowledged) but `GET /incidents?status=` takes ONE. The source asks twice (limit 200 each)
 *      and merges, newest first. If either answer has a next cursor the list says it is partial; it never pages an open list.
 *      Resolved and all pages by the opaque `cursor`.
 *   2. `env` is the session's current environment; without one the list is the whole company (the server applies env_scope).
 *      `assignee` is a member id (the contract has `assignee`); `from` is an ISO time (the contract has `from`).
 *      Q-101 (open owner question): what "assignee" means. The API's interim matches it, lower-cased, against `acked_by` (who acknowledged);
 *      the web sends the lower-cased id the same way and the fake filters the same way. Change both with the answer to Q-101.
 *   3. NAMES. `acked_by` and `actor_id` are ids; the contract has no member names in an incident. They are looked up in the members
 *      list (item 15): "you" for the signed-in user, the name (or the e-mail when the member has no name) for a member. An id the
 *      loaded list does not hold is NOT called a former member: an `actor_id` of an act by an API token is the token id (api
 *      incidents/access.ts), and the list stops at 1000 members, so the timeline says "a member or an API token" and the owner column
 *      "a member". While the list is loading, failed or is not for this member (403, a limited member) the words are "a member" too.
 *      The chain of levels (who was notified) comes only from event `data` (item 5).
 *   4. `ai_summary` is the AI document of T-082 (@dozor/contracts/incidents/ai `summaryView`), read tolerantly (present.ts summaryState):
 *        { state: 'ready', happening, cause|null, actions: string[], sources: string[], source_refs: [{kind, id, label}], updated_at }
 *        { state: 'pending' }   AI on, the incident is open, no summary yet (it is built by the worker, at most once a minute)
 *        { state: 'failed' }    AI on, the last attempt failed and there is no summary yet
 *        { state: 'unavailable', reason: 'company_off' | 'not_configured' }   AI off: the card and its controls are HIDDEN
 *        null                   nothing to show (a resolved incident without a summary)
 *      `source_refs` kinds (check, deploy, similar incident) are translated here; without them the plain `sources` labels are shown. A
 *      document without `state` is read as a summary (the demo data). Anything else is "no summary" (never a crash, never raw JSON).
 *      Only the detail and the list answers carry the state; the answers of ack, resolve, ... carry a stored summary or null.
 *   5. Event `data` (a bounded JSON object) is read tolerantly, strings and numbers only, by type:
 *        opened: { reason?, check?, severity? }   notified: { channels?: string[], recipient?: string, level?: number }
 *        acked: { source?, mtta_ms? }   escalated: { level?: number (the 1-based level that was notified), recipient? }   note: { text }   status_page: { state?, message? }
 *        resolved: { reason?: 'auto'|'manual'|'orphaned', mttr_ms? }   grouped: { title? }
 *      core writes camelCase (`mttaMs`, `mttrMs`); both spellings are read. A missing field only makes the line shorter.
 *   6. Events come oldest first, 200 per page (`events_next_cursor`); the screen shows a "load more" button when there is a next page.
 *   7. The `Idempotency-Key` of every POST is the key of the user ACTION (useActionKey). Ack, escalate, resolve answer the Incident;
 *      note and status-page answer the created IncidentEvent. 409 on an action = the state moved on (somebody else acknowledged or
 *      resolved): the screen refreshes. 403 = no right. 404 = no such incident or out of scope (the same screen, no hint which).
 *   8. TIME. `escalate_at` is a server instant; the countdown uses the browser clock, so a wrong device clock shows a wrong number.
 *      The server does the escalation, never the countdown: at zero the screen only re-reads the incident.
 *   9. LIVE UPDATES over WebSocket are out of scope. The app foundation invalidates the `incidents` resource on incident.* events when
 *      the channel is up; this feature adds polling (POLL_MS) of an open incident and of the open list as the fallback, and
 *      re-reads on window focus (react-query default).
 *  10. COUNT. The navigation badge has no count endpoint: it reads the first page (limit 200) of each open status and shows the lower bound (at most
 *      400; the shell's badge takes a number only) when a next cursor exists. A `GET /incidents/count?status=` (or a `total` in the page) would make it exact.
 *  11. No endpoint for "was this summary useful" (thumbs of N2), snooze from the web (a push action), or the service of a manual
 *      incident (the form offers none: service_id = null). Members list for the "assignee" filter: only "me" is offered.
 *  12. T-232 FIELDS. Every incident carries `escalation_level`, `manual` and `has_postmortem`. Escalate sends `{expect_level}` = the level the
 *      screen showed; a stale level is 200 with the CURRENT incident and nothing is paged. The body of that answer is the plain incident
 *      (the `unchanged` mark goes to the audit entry only), so the client cannot tell it from a press that worked and shows no notice: the
 *      incident it gets back is shown at once, the same way. `has_postmortem` shows the postmortem link (any status, every role); there is
 *      no GET of the postmortem per view any more.
 *  13. DEPENDENCY CHAIN (A2, "Цепочка зависимостей"). `GET /services/graph?env={incident.env_id}` -> {nodes, edges}; an edge `from -> to`
 *      reads "`from` depends on `to`". BUSINESS_LOGIC 4.3: an alert of a service with a failed dependency is ADDED to the incident of the
 *      root cause, so an incident that took in such alerts (events `grouped`, data `{checkId, serviceId}` as core writes them; snake_case
 *      read too) is the root-cause incident and its `root_service_id` is the root cause. The chain is drawn from the grouped services to
 *      the root through the edges that count (manual, or traffic once confirmed: Q-39; core `transitiveDependents`/`dependentPath`); a grouped service with no such path
 *      any more is listed apart, never joined by an invented arrow. Without grouped services the root is shown alone, NOT called
 *      "root cause". The grouped services are read from the events LOADED so far (the incident page and the pages "show more" added):
 *      a grouped event on a page not loaded yet is not in the chain, and the root is called "root cause" only once one is loaded.
 *      GAP: the incident has no `grouped_into` (core has it): on the own incident of a dependent service the chain cannot point to the
 *      root it was absorbed into. Asked of the backend: `grouped_into: Uuid | null` on Incident.
 *      GAP: the "503"/"degraded" words of the mockup would be the graph node `state`; the contract has an optional `state`, but the API
 *      serves only {id, name, type} (api services/graph.controller.ts), so in production no state is shown. The card shows one when sent.
 *      GAP: the contract does not describe the data of a `grouped` event; `{checkId, serviceId}` is what core writes today.
 *      ACCESS: the graph is company-wide `view`; a member limited to some environments gets 403 env_scope_denied, so it is not asked
 *      for them, and any 403 is a final placeholder (no retry, no polling).
 *  14. LAST ERROR. `GET /checks/{root_check_id}/results?env={env_id}&limit=100&from=..[&to={resolved_at}]`: raw points, newest first.
 *      The window starts at the incident's start, at most 30 days back (the longest raw window of the server), and ends at the resolution
 *      (fixed: read once) or now (re-read while open). The newest point with `outcome: fail` is the last error: its text (or
 *      `HTTP {status}`), time, location, status code and latency. `no_data` is not a failure. None in the window: a placeholder.
 *      GAP: "3/3 attempts" and the timeout of the mockup have no field (no round or attempt count per point, no timeout in a result).
 *      DENIAL (T-432, Q-59): a last error `auth_failed` / `forbidden` (with its params) is put in words by the check's kind (token or
 *      login, checks/model.ts denialText). Neither the incident nor a result carries the kind, so ONLY then `GET /checks/{root_check_id}`
 *      is read (the kind only; it never changes, so it is read once). A 403, a failure, an unknown kind or not loaded yet: the raw error.
 *  15. MEMBERS. `GET /orgs/{org}/members` for names (item 3). Company-wide `view`: not asked for a limited member (403
 *      env_scope_denied), a 403 is kept as final. Read once per company and kept 5 minutes; at most 1000 members are served.
 */
export const INCIDENTS_PATH = '/incidents';
/** How often an open list and an open incident are re-read when no event arrives. */
export const POLL_MS = 30_000;
export const OPEN_LIMIT = 200;
export const PAGE_LIMIT = 50;

export type ListView = 'open' | 'resolved' | 'all';

export interface ListRequest {
  readonly view: ListView;
  /** null: the whole company. */
  readonly envId: string | null;
  /** A member id; null: anybody. */
  readonly assignee: string | null;
  /** ISO time: only incidents started at or after it (resolved and all views). */
  readonly from: string | null;
  readonly cursor: string | null;
  readonly signal: AbortSignal;
}

export interface IncidentPage {
  readonly items: readonly IncidentRecord[];
  readonly nextCursor: string | null;
  /** The open view had more than one page: not every open incident is shown. */
  readonly partial: boolean;
}

export interface DetailRequest {
  readonly id: string;
  readonly eventsCursor: string | null;
  readonly signal: AbortSignal;
}

/** The results asked for the last error (item 14). */
export interface ResultsRequest {
  readonly checkId: string;
  readonly envId: string;
  /** ISO time the window starts at (the incident's start, at most 30 days before the end); null: the server's default window. */
  readonly from: string | null;
  /** ISO time the window ends at (the resolution of a resolved incident); null: now. */
  readonly to: string | null;
  readonly signal: AbortSignal;
}
export const RESULTS_LIMIT = 100;

export interface IncidentsSource {
  list(request: ListRequest): Promise<IncidentPage>;
  /** The dependency graph of an environment (item 13). */
  graph(envId: string, signal: AbortSignal): Promise<ServiceGraphData>;
  /** Raw results of a check, newest first (item 14). */
  results(request: ResultsRequest): Promise<readonly ResultPoint[]>;
  /**
   * The kind of a check (item 14, T-432), null for a kind this client does not know. Optional: a source without it (the demo data) has
   * no kind, and the last error is shown as the raw text.
   */
  checkKind?(checkId: string, signal: AbortSignal): Promise<CheckKindValue | null>;
  /** The members of the company (items 3 and 15). */
  members(orgId: string, signal: AbortSignal): Promise<readonly MemberRecord[]>;
  get(request: DetailRequest): Promise<IncidentDetailRecord>;
  ack(id: string, idempotencyKey: string): Promise<IncidentRecord>;
  /** `expectLevel` is the `escalation_level` the screen showed (item 12): another level by now answers 200 with the current incident and pages nothing. */
  escalate(id: string, idempotencyKey: string, expectLevel?: number): Promise<IncidentRecord>;
  resolve(id: string, idempotencyKey: string): Promise<IncidentRecord>;
  note(id: string, text: string, idempotencyKey: string): Promise<IncidentEventRecord>;
  statusPage(id: string, state: StatusPageState, message: string, idempotencyKey: string): Promise<IncidentEventRecord>;
  create(body: CreateBody, idempotencyKey: string): Promise<IncidentRecord>;
}

export function parseIncidentPage(raw: unknown) {
  const page = parsePage(raw);
  if (page === null) throw new TypeError('incidents: the page does not match the contract');
  return page;
}

function one(raw: unknown): IncidentRecord {
  const incident = parseIncident(raw);
  if (incident === null) throw new TypeError('incidents: the answer does not match the contract');
  return incident;
}

function oneEvent(raw: unknown): IncidentEventRecord {
  const event = parseEvent(raw);
  if (event === null) throw new TypeError('incidents: the event does not match the contract');
  return event;
}

function detail(raw: unknown): IncidentDetailRecord {
  const parsed = parseDetail(raw);
  if (parsed === null) throw new TypeError('incidents: the incident does not match the contract');
  return parsed;
}

const byStartDesc = (a: IncidentRecord, b: IncidentRecord): number => Date.parse(b.started_at) - Date.parse(a.started_at) || (a.id === b.id ? 0 : a.id < b.id ? -1 : 1);

export function createHttpIncidentsSource(api: ReturnType<typeof useApi>): IncidentsSource {
  const path = (id: string, tail = ''): string => `${INCIDENTS_PATH}/${encodeURIComponent(id)}${tail}`;
  const filters = (r: ListRequest) => ({
    ...(r.envId === null ? {} : { env: r.envId }),
    // Q-101: the API lower-cases it and matches acked_by
    ...(r.assignee === null ? {} : { assignee: r.assignee.toLowerCase() }),
    ...(r.from === null ? {} : { from: r.from }),
  });
  const ask = (r: ListRequest, status: string | undefined, limit: number, cursor: string | null) =>
    api.request({ path: INCIDENTS_PATH, query: { ...filters(r), ...(status === undefined ? {} : { status }), limit, ...(cursor === null ? {} : { cursor }) }, signal: r.signal, parse: parseIncidentPage });
  const post = <T,>(id: string, tail: string, key: string, parse: (raw: unknown) => T, body?: unknown) =>
    api.request({ method: 'POST', path: path(id, tail), idempotencyKey: key, parse, ...(body === undefined ? {} : { body }) });
  return {
    async list(r) {
      if (r.view === 'open') {
        // `from` has no meaning for what is still open
        const open: ListRequest = { ...r, from: null };
        const [triggered, acknowledged] = await Promise.all([ask(open, 'triggered', OPEN_LIMIT, null), ask(open, 'acknowledged', OPEN_LIMIT, null)]);
        return { items: [...triggered.items, ...acknowledged.items].sort(byStartDesc), nextCursor: null, partial: triggered.next_cursor !== null || acknowledged.next_cursor !== null };
      }
      const page = await ask(r, r.view === 'resolved' ? 'resolved' : undefined, PAGE_LIMIT, r.cursor);
      return { items: page.items, nextCursor: page.next_cursor, partial: false };
    },
    get: (r) => api.request({ path: path(r.id), query: { events_limit: 200, ...(r.eventsCursor === null ? {} : { events_cursor: r.eventsCursor }) }, signal: r.signal, parse: detail }),
    graph: (envId, signal) => api.request({ path: '/services/graph', query: { env: envId }, signal, parse: parseServiceGraph }),
    results: (r) => api.request({
      path: `/checks/${encodeURIComponent(r.checkId)}/results`,
      query: { env: r.envId, limit: RESULTS_LIMIT, ...(r.from === null ? {} : { from: r.from }), ...(r.to === null ? {} : { to: r.to }) },
      signal: r.signal,
      parse: parseResultPoints,
    }),
    checkKind: (checkId, signal) => api.request({ path: `/checks/${encodeURIComponent(checkId)}`, signal, parse: parseCheckKind }),
    members: (orgId, signal) => api.request({ path: `/orgs/${encodeURIComponent(orgId)}/members`, signal, parse: parseMembers }),
    ack: (id, key) => post(id, '/ack', key, one, { source: 'web' }),
    escalate: (id, key, expectLevel) => post(id, '/escalate', key, one, expectLevel === undefined ? undefined : { expect_level: expectLevel }),
    resolve: (id, key) => post(id, '/resolve', key, one),
    note: (id, text, key) => post(id, '/notes', key, oneEvent, { text }),
    statusPage: (id, state, message, key) => post(id, '/status-page', key, oneEvent, { state, message }),
    create: (body, key) => api.request({ method: 'POST', path: INCIDENTS_PATH, idempotencyKey: key, body, parse: one }),
  };
}
