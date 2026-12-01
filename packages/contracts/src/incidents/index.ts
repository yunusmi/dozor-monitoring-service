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
  text,
  userOrToken,
} from '../common/index.ts';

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
export const IncidentDetail = Incident.extend({
  events: list(IncidentEvent, 1000),
  alerts: list(IncidentAlert, 1000),
});

export const ListIncidentsQuery = z.strictObject({
  ...pageQueryShape,
  status: IncidentStatus.optional(),
  env: Uuid.optional(),
  service: Uuid.optional(),
  assignee: Uuid.optional(),
  from: Timestamp.optional(),
});

export const AckRequest = z.strictObject({ source: ActionSource });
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

export const endpoints = [
  defineEndpoint({ ...NONE, id: 'incidents.list', method: 'GET', path: '/api/v1/incidents', auth: READ, query: ListIncidentsQuery, response: Page(Incident), summary: 'Incidents' }),
  defineEndpoint({ ...NONE, id: 'incidents.create', method: 'POST', path: '/api/v1/incidents', auth: WRITE, body: CreateIncidentRequest, response: Incident, summary: 'Create an incident by hand' }),
  defineEndpoint({ ...NONE, id: 'incidents.get', method: 'GET', path: '/api/v1/incidents/{id}', auth: READ, params: IdParams, response: IncidentDetail, summary: 'Incident with events, alerts and AI summary' }),
  defineEndpoint({ ...NONE, id: 'incidents.ack', method: 'POST', path: '/api/v1/incidents/{id}/ack', auth: WRITE_OR_ACTION, params: IdParams, body: AckRequest, response: Incident, status: 200, summary: 'Acknowledge' }),
  defineEndpoint({ ...NONE, id: 'incidents.escalate', method: 'POST', path: '/api/v1/incidents/{id}/escalate', auth: WRITE_OR_ACTION, params: IdParams, response: Incident, status: 200, summary: 'Escalate to the next level now' }),
  defineEndpoint({ ...NONE, id: 'incidents.snooze', method: 'POST', path: '/api/v1/incidents/{id}/snooze', auth: WRITE_OR_ACTION, params: IdParams, body: SnoozeRequest, response: Incident, status: 200, summary: 'Mute repeats to the caller for N minutes' }),
  defineEndpoint({ ...NONE, id: 'incidents.note', method: 'POST', path: '/api/v1/incidents/{id}/notes', auth: WRITE, params: IdParams, body: NoteRequest, response: IncidentEvent, summary: 'Add a note' }),
  defineEndpoint({ ...NONE, id: 'incidents.resolve', method: 'POST', path: '/api/v1/incidents/{id}/resolve', auth: WRITE, params: IdParams, response: Incident, status: 200, summary: 'Resolve by hand' }),
  defineEndpoint({ ...NONE, id: 'incidents.statusPage', method: 'POST', path: '/api/v1/incidents/{id}/status-page', auth: WRITE, params: IdParams, body: IncidentStatusPageRequest, response: IncidentEvent, summary: 'Publish an update to the status page' }),
  defineEndpoint({ ...NONE, id: 'incidents.postmortem.get', method: 'GET', path: '/api/v1/incidents/{id}/postmortem', auth: READ, params: IdParams, response: Postmortem, summary: 'Postmortem' }),
  defineEndpoint({ ...NONE, id: 'incidents.postmortem.put', method: 'PUT', path: '/api/v1/incidents/{id}/postmortem', auth: WRITE, params: IdParams, body: PutPostmortemRequest, response: Postmortem, summary: 'Save the postmortem' }),
  defineEndpoint({ ...NONE, id: 'incidents.postmortem.draft', method: 'POST', path: '/api/v1/incidents/{id}/postmortem/draft', auth: WRITE, params: IdParams, response: Postmortem, status: 200, summary: 'AI draft of the postmortem' }),
] as const;

