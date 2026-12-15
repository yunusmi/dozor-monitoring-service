import { z } from 'zod';
import {
  ACTION_TOKEN,
  ActionSource,
  IncidentStatus,
  JsonPayload,
  NONE,
  Page,
  Severity,
  StatusUpdateState,
  Timestamp,
  Uuid,
  defineEndpoint,
  list,
  pageQueryShape,
  qInt,
  text,
  userOrToken,
} from '../common/index.ts';

/** The level has no artificial cap (a manual restart of a finished plan adds levels): any non-negative safe integer. */
/** One below the safe maximum: the request-bounds guard of contract.test.ts wants a bound strictly under it. */
export const MAX_EXPECT_LEVEL = Number.MAX_SAFE_INTEGER - 1;
export const Incident = z.object({
  id: Uuid,
  /** `147` for INC-147; unique per company. */
  number: z.int().min(1),
  env_id: Uuid,
  root_check_id: Uuid.nullable(),
  root_service_id: Uuid.nullable(),
  severity: Severity,
  status: IncidentStatus,
  title: text(300, 1),
  started_at: Timestamp,
  acked_at: Timestamp.nullable(),
  acked_by: Uuid.nullable(),
  resolved_at: Timestamp.nullable(),
  escalated: z.boolean(),
  /** Level the incident has reached (0: step 0). A client sends it back as `expect_level` of POST /escalate, so one press pages at most one level. */
  escalation_level: z.int().min(0),
  /** Opened by a person (POST /incidents), not by a check round or an agent. */
  manual: z.boolean(),
  /** A postmortem row exists (GET /incidents/{id}/postmortem is not a 404). */
  has_postmortem: z.boolean(),
  last_notified_at: Timestamp.nullable(),
  policy_id: Uuid.nullable(),
  escalate_at: Timestamp.nullable(),
  /** AI summary document; its inner structure is the AI task's (Q-13, Q-22). */
  ai_summary: JsonPayload.nullable(),
});

export const INCIDENT_EVENT_TYPES = ['opened', 'notified', 'acked', 'escalated', 'note', 'status_page', 'resolved', 'grouped'] as const;
export const IncidentEvent = z.object({
  id: Uuid,
  at: Timestamp,
  type: z.enum(INCIDENT_EVENT_TYPES),
  actor_id: Uuid.nullable(),
  data: JsonPayload,
});
export const IncidentAlert = z.object({ check_id: Uuid, first_at: Timestamp, last_at: Timestamp, count: z.int().min(1) });
export const MAX_EVENTS_PER_PAGE = 200;
export const MAX_ALERTS = 1000;
/** Events are a page (oldest first) of an incident that may run for days; alerts are grouped, so they stay few. */
export const IncidentDetail = Incident.extend({
  events: list(IncidentEvent, MAX_EVENTS_PER_PAGE),
  events_next_cursor: text(512, 1).nullable(),
  alerts: list(IncidentAlert, MAX_ALERTS),
});
export const IncidentDetailQuery = z.strictObject({ events_cursor: text(512, 1).optional(), events_limit: qInt(1, MAX_EVENTS_PER_PAGE).default(MAX_EVENTS_PER_PAGE) });

export const ListIncidentsQuery = z.strictObject({
  ...pageQueryShape,
  status: IncidentStatus.optional(),
  env: Uuid.optional(),
  service: Uuid.optional(),
  assignee: Uuid.optional(),
  from: Timestamp.optional(),
});

export const AckRequest = z.strictObject({ source: ActionSource });
/** Optional body: the level the person saw. If the incident moved on by now the answer is 200 with the incident and nothing is sent. */
export const EscalateRequest = z.strictObject({ expect_level: z.int().min(0).max(MAX_EXPECT_LEVEL).optional() });
export const MAX_SNOOZE_MINUTES = 1440;
export const SnoozeRequest = z.strictObject({ minutes: z.int().min(1).max(MAX_SNOOZE_MINUTES) });
export const NoteRequest = z.strictObject({ text: text(4000, 1) });
export const IncidentStatusPageRequest = z.strictObject({ state: StatusUpdateState, message: text(4000) });
/** Manual creation: `POST /incidents`. API.md gives no body; this is the minimum a manual incident needs. */
export const CreateIncidentRequest = z.strictObject({
  env_id: Uuid,
  service_id: Uuid.nullable(),
  severity: Severity,
  title: text(300, 1),
});

// ---- postmortem ----
export const POSTMORTEM_STATUSES = ['draft', 'review', 'published'] as const;
export const PostmortemStatus = z.enum(POSTMORTEM_STATUSES);
const sections = {
  summary: text(20_000).optional(),
  impact: text(20_000).optional(),
  root_cause: text(20_000).optional(),
  resolution: text(20_000).optional(),
  lessons: text(20_000).optional(),
} as const;
export const PostmortemTask = z.object({ title: text(300, 1), owner_id: Uuid.nullable().optional(), done: z.boolean().optional() });
export const PostmortemTaskInput = z.strictObject({ title: text(300, 1), owner_id: Uuid.nullable().optional(), done: z.boolean().optional() });
export const Postmortem = z.object({
  id: Uuid,
  incident_id: Uuid,
  status: PostmortemStatus,
  body: z.object(sections),
  tasks: list(PostmortemTask, 100),
  updated_at: Timestamp,
});
export const PutPostmortemRequest = z.strictObject({
  status: PostmortemStatus,
  body: z.strictObject(sections),
  tasks: z.array(PostmortemTaskInput).max(100),
});

const IdParams = z.strictObject({ id: Uuid });
const READ = userOrToken('incidents:read');
const WRITE = userOrToken('incidents:write');
/** Ack, escalate and snooze also work from a push or Telegram action with a one-time token. */
const WRITE_OR_ACTION = [...WRITE, ...ACTION_TOKEN];

/** Incidents */
export const incidentsList = defineEndpoint({ ...NONE, id: 'incidents.list', action: 'incidents.view', method: 'GET', path: '/api/v1/incidents', auth: READ, query: ListIncidentsQuery, response: Page(Incident), summary: 'Incidents' });

/** Create an incident by hand */
export const incidentsCreate = defineEndpoint({ ...NONE, id: 'incidents.create', action: 'incidents.create', minRole: 'engineer', method: 'POST', path: '/api/v1/incidents', auth: WRITE, body: CreateIncidentRequest, response: Incident, summary: 'Create an incident by hand' });

/** Incident with events, alerts and AI summary */
export const incidentsGet = defineEndpoint({ ...NONE, id: 'incidents.get', action: 'incidents.view', method: 'GET', path: '/api/v1/incidents/{id}', auth: READ, params: IdParams,
  query: IncidentDetailQuery, response: IncidentDetail, summary: 'Incident with events, alerts and AI summary' });

/** Acknowledge */
export const incidentsAck = defineEndpoint({ ...NONE, id: 'incidents.ack', action: 'incidents.ack', minRole: 'engineer', method: 'POST', path: '/api/v1/incidents/{id}/ack', auth: WRITE_OR_ACTION, params: IdParams, body: AckRequest, response: Incident, status: 200, summary: 'Acknowledge' });

/** Escalate to the next level now */
export const incidentsEscalate = defineEndpoint({ ...NONE, id: 'incidents.escalate', action: 'incidents.escalate', minRole: 'engineer', method: 'POST', path: '/api/v1/incidents/{id}/escalate', auth: WRITE_OR_ACTION, params: IdParams, body: EscalateRequest.optional(), response: Incident, status: 200, summary: 'Escalate to the next level now' });

/** Mute repeats to the caller for N minutes */
export const incidentsSnooze = defineEndpoint({ ...NONE, id: 'incidents.snooze', action: 'incidents.ack', minRole: 'engineer', method: 'POST', path: '/api/v1/incidents/{id}/snooze', auth: WRITE_OR_ACTION, params: IdParams, body: SnoozeRequest, response: Incident, status: 200, summary: 'Mute repeats to the caller for N minutes' });

/** Add a note */
export const incidentsNote = defineEndpoint({ ...NONE, id: 'incidents.note', action: 'incidents.note', minRole: 'engineer', method: 'POST', path: '/api/v1/incidents/{id}/notes', auth: WRITE, params: IdParams, body: NoteRequest, response: IncidentEvent, summary: 'Add a note' });

/** Resolve by hand */
export const incidentsResolve = defineEndpoint({ ...NONE, id: 'incidents.resolve', action: 'incidents.resolve', minRole: 'engineer', method: 'POST', path: '/api/v1/incidents/{id}/resolve', auth: WRITE, params: IdParams, response: Incident, status: 200, summary: 'Resolve by hand' });

/** Publish an update to the status page */
export const incidentsStatusPage = defineEndpoint({ ...NONE, id: 'incidents.statusPage', action: 'status_page.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/incidents/{id}/status-page', auth: WRITE, params: IdParams, body: IncidentStatusPageRequest, response: IncidentEvent, summary: 'Publish an update to the status page' });

/** Postmortem */
export const incidentsPostmortemGet = defineEndpoint({ ...NONE, id: 'incidents.postmortem.get', action: 'incidents.view', method: 'GET', path: '/api/v1/incidents/{id}/postmortem', auth: READ, params: IdParams, response: Postmortem, summary: 'Postmortem' });

/** Save the postmortem */
export const incidentsPostmortemPut = defineEndpoint({ ...NONE, id: 'incidents.postmortem.put', action: 'postmortems.manage', minRole: 'engineer', method: 'PUT', path: '/api/v1/incidents/{id}/postmortem', auth: WRITE, params: IdParams, body: PutPostmortemRequest, response: Postmortem, summary: 'Save the postmortem' });

/** AI draft of the postmortem */
export const incidentsPostmortemDraft = defineEndpoint({ ...NONE, id: 'incidents.postmortem.draft', action: 'postmortems.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/incidents/{id}/postmortem/draft', auth: WRITE, params: IdParams, response: Postmortem, status: 200, summary: 'AI draft of the postmortem' });

export const endpoints = [incidentsList, incidentsCreate, incidentsGet, incidentsAck, incidentsEscalate, incidentsSnooze, incidentsNote, incidentsResolve, incidentsStatusPage, incidentsPostmortemGet, incidentsPostmortemPut, incidentsPostmortemDraft] as const;


// The outbox payload of an incident message (T-240): not an endpoint, shared by the writers in apps/api and apps/worker and the notifier.
export * from './notify.ts';
