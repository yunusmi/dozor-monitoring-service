// The only file of this feature that imports @dozor/contracts (the incidents schemas). Everything else imports from here.
// `ws` (events of the live channel) is NOT used by this feature: the app foundation already maps incident.* events to the `incidents`
// query resource (app/api/invalidation.ts), and every key of this feature is built by queryKey(), so a pushed event refreshes it.
import { toClient, MAX_PAGE_LIMIT, Page as PageOf } from '@dozor/contracts/common';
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
