// The only file of this feature that imports @dozor/contracts (the incidents schemas, and for A2 the services graph, the check results
// and the members list). Everything else imports from here.
// `ws` (events of the live channel) is NOT used by this feature: the app foundation already maps incident.* events to the `incidents`
// query resource (app/api/invalidation.ts), and every key of this feature is built by queryKey(), so a pushed event refreshes it.
import { RawResultPoint } from '@dozor/contracts/checks';
import { CHECK_KINDS, toClient, MAX_PAGE_LIMIT, Page as PageOf } from '@dozor/contracts/common';
import { orgsMembersList } from '@dozor/contracts/orgs';
import { ServiceGraph } from '@dozor/contracts/services';
import type { DepEdge } from '@dozor/core/config';
import {
  AckRequest,
  CreateIncidentRequest,
  Incident,
  IncidentDetail,
  IncidentEvent,
  IncidentStatusPageRequest,
  INCIDENT_EVENT_TYPES,
  MAX_EVENTS_PER_PAGE,
  NoteRequest,
} from '@dozor/contracts/incidents';

const CLIENT_INCIDENT = toClient(Incident);
const CLIENT_DETAIL = toClient(IncidentDetail);
const CLIENT_EVENT = toClient(IncidentEvent);
const CLIENT_PAGE = toClient(PageOf(Incident));

/** An incident as the tolerant client schema reads it: an enum is an open string, so an unknown status is shown as it is and offers no action. */
export type IncidentRecord = NonNullable<ReturnType<typeof parseIncident>>;
export type IncidentDetailRecord = NonNullable<ReturnType<typeof parseDetail>>;
export type IncidentEventRecord = NonNullable<ReturnType<typeof parseEvent>>;
export type IncidentPageRecord = NonNullable<ReturnType<typeof parsePage>>;

export function parseIncident(raw: unknown) {
  const parsed = CLIENT_INCIDENT.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
export function parseDetail(raw: unknown) {
  const parsed = CLIENT_DETAIL.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
export function parseEvent(raw: unknown) {
  const parsed = CLIENT_EVENT.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
export function parsePage(raw: unknown) {
  const parsed = CLIENT_PAGE.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export { INCIDENT_EVENT_TYPES, MAX_EVENTS_PER_PAGE, MAX_PAGE_LIMIT };

// ---- A2 context: the dependency graph, the results of the failing check, the members (source.ts, items 13-15) ----
const CLIENT_GRAPH = toClient(ServiceGraph);
const CLIENT_POINT = toClient(RawResultPoint);
const CLIENT_MEMBERS = toClient(orgsMembersList.response);

export interface ServiceNode {
  readonly id: string;
  readonly name: string;
  /** As sent: an unknown type gets the generic icon. */
  readonly type: string;
  /** As sent; undefined or an unknown value is "state unknown". */
  readonly state: string | undefined;
}
export interface ServiceGraphData {
  readonly nodes: readonly ServiceNode[];
  readonly edges: readonly DepEdge[];
}
export type ResultPoint = NonNullable<ReturnType<typeof CLIENT_POINT.parse>>;
export type MemberRecord = ReturnType<typeof CLIENT_MEMBERS.parse>[number];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The graph of an environment. A broken answer throws (the chain says it could not be loaded); it is never half read. */
export function parseServiceGraph(raw: unknown): ServiceGraphData {
  const graph = CLIENT_GRAPH.parse(raw);
  return {
    nodes: graph.nodes.map((n) => ({ id: n.id, name: n.name, type: n.type, state: n.state })),
    // an unknown `source` of a newer server is read as `traffic`: it counts only once confirmed (Q-39)
    edges: graph.edges.map((e) => ({ from: e.from, to: e.to, source: e.source === 'manual' ? 'manual' : 'traffic', confirmed: e.confirmed })),
  };
}

/**
 * The raw points of a results page. Without `step` the server sends raw points; an aggregated point (no `outcome`) is skipped. A raw
 * point that does not match the contract throws: skipping it could hide the newest failure and show an older one as "the last".
 */
export function parseResultPoints(raw: unknown): ResultPoint[] {
  if (!isRecord(raw) || !Array.isArray(raw['points'])) throw new TypeError('results: no points');
  return (raw['points'] as unknown[]).flatMap((point) => (isRecord(point) && 'outcome' in point ? [CLIENT_POINT.parse(point)] : []));
}

export type CheckKindValue = (typeof CHECK_KINDS)[number];

/**
 * T-432: the kind of the incident's check from `GET /checks/{id}` (only the kind is read: the last-error card words a denial by it). An
 * answer that is not an object throws (the card keeps the raw error); a kind this client does not know is null (the raw error too).
 */
export function parseCheckKind(raw: unknown): CheckKindValue | null {
  if (!isRecord(raw)) throw new TypeError('check: not an object');
  const kind = raw['kind'];
  return CHECK_KINDS.find((known) => known === kind) ?? null;
}

/** The members of the company (a list; a page-shaped answer is read too). */
export function parseMembers(raw: unknown): MemberRecord[] {
  return [...CLIENT_MEMBERS.parse(isRecord(raw) && 'items' in raw ? raw['items'] : raw)];
}

/** The statuses, severities, sources and status-page states this client offers; the values are the contract's. */
export const STATUS_PAGE_STATES = ['investigating', 'identified', 'monitoring', 'resolved'] as const;
export type StatusPageState = (typeof STATUS_PAGE_STATES)[number];
export type ActionSourceValue = 'web';
export type SeverityValue = 'warning' | 'critical';

export const NOTE_MAX = 4000;
export const TITLE_MAX = 300;
export const STATUS_MESSAGE_MAX = 4000;

/** Would the contract accept these bodies? The screens show their own field errors first; this is the last check before the wire. */
export const ackBodyIsValid = (): boolean => AckRequest.safeParse({ source: 'web' }).success;
export const noteBodyIsValid = (text: string): boolean => NoteRequest.safeParse({ text }).success;
export const statusPageBodyIsValid = (state: string, message: string): boolean => IncidentStatusPageRequest.safeParse({ state, message }).success;
export const createBodyIsValid = (body: CreateBody): boolean => CreateIncidentRequest.safeParse(body).success;

export interface CreateBody {
  readonly env_id: string;
  readonly service_id: string | null;
  readonly severity: SeverityValue;
  readonly title: string;
}
