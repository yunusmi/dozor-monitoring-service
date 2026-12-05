import { isApiError, type useApi } from '../../app/public';
import {
  parseDetail,
  parseEvent,
  parseIncident,
  parsePage,
  type CreateBody,
  type IncidentDetailRecord,
  type IncidentEventRecord,
  type IncidentRecord,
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
 *   3. NAMES. `acked_by` and `actor_id` are ids; the contract has no member names in an incident. The screen says "you" for the signed-in
 *      user and "a member" for anybody else, and the chain of levels (who was notified) comes only from event `data` (item 5). A
 *      members source (team feature) can supply names later.
 *   4. `ai_summary` is the AI task's document (Q-13, Q-22). ASSUMED object, every field optional, unknown fields ignored:
 *        { happening: string, cause: string, actions: string[], sources: string[], updated_at: ISO time }
 *      Anything else is read as "no summary" (never a crash, never raw JSON on screen). null means "none yet or the company turned AI off":
 *      the contract cannot tell the two apart, so the screen says only that there is no summary.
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
 *  12. POSTMORTEM LINK. `IncidentDetail` has no "has a postmortem" flag; the only way to know is GET /incidents/{id}/postmortem, which answers
 *      404 while there is none. The page asks once (no polling): 200 shows the link (any status, every role: the route is viewer-readable),
 *      404 is "none" (no link, no error), any other failure also shows no link (a missing link is not worth a banner).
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

export interface IncidentsSource {
  list(request: ListRequest): Promise<IncidentPage>;
  get(request: DetailRequest): Promise<IncidentDetailRecord>;
  /** Whether the incident has a postmortem (item 12): GET of it answers 404 while none. */
  hasPostmortem(id: string, signal: AbortSignal): Promise<boolean>;
  ack(id: string, idempotencyKey: string): Promise<IncidentRecord>;
  escalate(id: string, idempotencyKey: string): Promise<IncidentRecord>;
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
    async hasPostmortem(id, signal) {
      try {
        await api.request({ path: path(id, '/postmortem'), signal, parse: (raw: unknown) => raw });
        return true;
      } catch (error) {
        if (isApiError(error) && (error.status === 404 || error.code === 'not_found')) return false;
        throw error;
      }
    },
    ack: (id, key) => post(id, '/ack', key, one, { source: 'web' }),
    escalate: (id, key) => post(id, '/escalate', key, one),
    resolve: (id, key) => post(id, '/resolve', key, one),
    note: (id, text, key) => post(id, '/notes', key, oneEvent, { text }),
    statusPage: (id, state, message, key) => post(id, '/status-page', key, oneEvent, { state, message }),
    create: (body, key) => api.request({ method: 'POST', path: INCIDENTS_PATH, idempotencyKey: key, body, parse: one }),
  };
}
