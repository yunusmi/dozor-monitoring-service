// WebSocket `wss://<region host>/ws` (regionEndpoints(region).ws): a client subscribes to a company and its environments; the server pushes events and
// the client invalidates the matching query (API.md). Events carry ids and the new state, not whole documents.
import { z } from 'zod';
import { type Open, toClient, LIMITS, AgentStatusValue, CheckKind, IncidentStatus, ServiceState, Severity, Timestamp, Uuid, text } from '../common/index.ts';

export const MAX_WS_ENVS = LIMITS.environments;
export const SubscribeMessage = z.strictObject({ type: z.literal('subscribe'), org_id: Uuid, env_ids: z.array(Uuid).max(MAX_WS_ENVS) });
export const UnsubscribeMessage = z.strictObject({ type: z.literal('unsubscribe'), org_id: Uuid });
export const WsClientMessage = z.discriminatedUnion('type', [SubscribeMessage, UnsubscribeMessage]);

const envelope = { org_id: Uuid, env_id: Uuid.nullable(), at: Timestamp } as const;
function event<T extends string, D extends z.ZodRawShape>(type: T, data: D) {
  return z.object({ ...envelope, type: z.literal(type), data: z.object(data) });
}
const incidentData = { incident_id: Uuid, number: z.int().min(1), status: IncidentStatus, severity: Severity } as const;

export const WS_EVENT_TYPES = [
  'check.result',
  'service.state',
  'incident.opened',
  'incident.updated',
  'incident.acked',
  'incident.escalated',
  'incident.resolved',
  'incident.event',
  'agent.status',
  'schedule.changed',
] as const;

export const WsServerEvent = z.discriminatedUnion('type', [
  event('check.result', {
    check_id: Uuid,
    kind: CheckKind.optional(),
    location: text(64),
    ok: z.boolean(),
    latency_ms: z.int().min(0).nullable(),
    status: z.int().nullable(),
  }),
  event('service.state', { service_id: Uuid, state: ServiceState }),
  event('incident.opened', incidentData),
  event('incident.updated', incidentData),
  event('incident.acked', incidentData),
  event('incident.escalated', incidentData),
  event('incident.resolved', incidentData),
  event('incident.event', { incident_id: Uuid, event_id: Uuid, event_type: text(32) }),
  event('agent.status', { agent_id: Uuid, status: AgentStatusValue }),
  event('schedule.changed', { schedule_id: Uuid }),
]);
export type WsServerEvent = z.infer<typeof WsServerEvent>;

// Known types only (checked before): an unknown variant must not make a broken known event look valid.
const CLIENT_EVENT = toClient(WsServerEvent, { unknownVariants: false });

/** A server event as a client reads it: enums are open strings, the `type` and the `data` shape stay narrowable. */
export type ServerEvent = Open<z.output<typeof WsServerEvent>>;

export type ParsedServerEvent =
  | { readonly ok: true; readonly event: ServerEvent }
  /** A newer server may send an event type this client does not know: skip it, do not drop the connection. */
  | { readonly ok: false; readonly reason: 'unknown_type' | 'invalid' };

const KNOWN: ReadonlySet<string> = new Set(WS_EVENT_TYPES);

/** Parses a server message; an unknown `type` is reported separately from a malformed known event. */
export function parseServerEvent(raw: unknown): ParsedServerEvent {
  if (typeof raw !== 'object' || raw === null || !('type' in raw) || typeof raw.type !== 'string') {
    return { ok: false, reason: 'invalid' };
  }
  if (!KNOWN.has(raw.type)) return { ok: false, reason: 'unknown_type' };
  // A client reads with the open schema: an enum value added later is kept, it does not fail the event.
  const parsed = CLIENT_EVENT.safeParse(raw);
  return parsed.success ? { ok: true, event: parsed.data } : { ok: false, reason: 'invalid' };
}
