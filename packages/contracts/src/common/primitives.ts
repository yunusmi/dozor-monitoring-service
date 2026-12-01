// Shared primitives of every contract domain. Rules of the package:
//  - request objects are strict (an unknown key is an error), response objects tolerate additions (older mobile
//    clients keep working when the server adds a field);
//  - every string, array, record and number has an upper bound;
//  - no transforms or pipes, so that the schemas convert to JSON Schema / OpenAPI both ways.
import { z } from 'zod';

export const Uuid = z.uuid();
export type Uuid = z.infer<typeof Uuid>;

/** ISO 8601 with an explicit offset (`2026-12-01T10:00:00+03:00` or `...Z`). A bare local time is rejected. */
export const Timestamp = z.iso.datetime({ offset: true });
export type Timestamp = z.infer<typeof Timestamp>;

export const SLUG_MIN_LENGTH = 3;
export const SLUG_MAX_LENGTH = 40;
/** Latin letters, digits and single hyphens (BUSINESS_LOGIC 1). Reserved names are checked by the server (core). */
export const Slug = z
  .string()
  .min(SLUG_MIN_LENGTH)
  .max(SLUG_MAX_LENGTH)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

/** Environment key (`production`, `stage`): a slug without the minimal length of a company slug. */
export const EnvKey = z
  .string()
  .min(1)
  .max(SLUG_MAX_LENGTH)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

/** `{org}` in a path: the id or the slug of the company (API.md does not say which; both are accepted). */
export const OrgRef = z.union([Uuid, Slug]);

export function text(max: number, min = 0): z.ZodString {
  return z.string().min(min).max(max);
}
export const Name = text(120, 1);
export const Email = z.email().max(254);
export const IanaTimeZone = text(64, 1);
export const Locale = z.enum(['ru', 'en']);
export const Hostname = text(253, 1);
export const Port = z.int().min(1).max(65535);
export const Url = z.url({ protocol: /^https?$/ }).max(2048);

export const REGIONS = ['ru', 'eu'] as const;
export const Region = z.enum(REGIONS);
export type Region = z.infer<typeof Region>;

export const ROLES = ['owner', 'admin', 'engineer', 'viewer'] as const;
export const Role = z.enum(ROLES);
export type Role = z.infer<typeof Role>;

export const SEVERITIES = ['warning', 'critical'] as const;
export const Severity = z.enum(SEVERITIES);
export type Severity = z.infer<typeof Severity>;

/** Where an incident action came from (`POST /incidents/{id}/ack`). */
export const ACTION_SOURCES = ['web', 'ios', 'android', 'telegram'] as const;
export const ActionSource = z.enum(ACTION_SOURCES);
export type ActionSource = z.infer<typeof ActionSource>;

/** Source of an audit entry (DATA_MODEL audit_log.source). */
export const AUDIT_SOURCES = ['web', 'ios', 'android', 'api'] as const;
export const AuditSource = z.enum(AUDIT_SOURCES);

export const MAX_ENV_SCOPE = 100;
/** `null` = every environment; a list = only these ids; an empty list = none (never widens to "all"). */
export const EnvScope = z.array(Uuid).max(MAX_ENV_SCOPE).nullable();
export type EnvScope = z.infer<typeof EnvScope>;

export const CLOUD_REGIONS = ['fra', 'hel', 'msk'] as const;
/** A cloud probe region or `agent:<uuid>`. */
export const RunFrom = z.union([z.enum(CLOUD_REGIONS), z.string().max(42).regex(/^agent:[0-9a-fA-F-]{36}$/)]);
export type RunFrom = z.infer<typeof RunFrom>;

export const CHECK_KINDS = [
  'http',
  'ssl',
  'dns',
  'tcp',
  'postgres',
  'redis',
  'rabbitmq',
  'kafka',
  'k8s',
  'node',
  'heartbeat',
] as const;
export const CheckKind = z.enum(CHECK_KINDS);
export type CheckKind = z.infer<typeof CheckKind>;

export const SERVICE_TYPES = ['http', 'postgres', 'redis', 'rabbitmq', 'kafka', 'server', 'cron', 'k8s'] as const;
export const ServiceType = z.enum(SERVICE_TYPES);

export const SECRET_NAME_MAX = 100;
export const SecretName = text(SECRET_NAME_MAX, 1).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
/** A reference to a secret by name: `{secret: "db-password"}`. The value never travels in a config. */
export const SecretRef = z.strictObject({ secret: SecretName });
export type SecretRef = z.infer<typeof SecretRef>;

/** Scopes of an API token (T2). Taken from the token screen of the mockups; the full list is an open question. */
export const API_TOKEN_SCOPES = [
  'checks:write',
  'deploys:write',
  'heartbeat:write',
  'incidents:read',
  'incidents:write',
  'metrics:read',
  'services:write',
] as const;
export const ApiTokenScope = z.enum(API_TOKEN_SCOPES);
export type ApiTokenScope = z.infer<typeof ApiTokenScope>;

export const NOTIFICATION_EVENTS = ['warning', 'critical', 'escalation', 'recovery', 'digest'] as const;
export const NotificationEvent = z.enum(NOTIFICATION_EVENTS);
export type NotificationEvent = z.infer<typeof NotificationEvent>;

export const CHANNEL_TYPES = ['telegram', 'email', 'webhook', 'push'] as const;
export const ChannelType = z.enum(CHANNEL_TYPES);
export type ChannelType = z.infer<typeof ChannelType>;

export const INCIDENT_STATUSES = ['triggered', 'acknowledged', 'resolved'] as const;
export const IncidentStatus = z.enum(INCIDENT_STATUSES);

export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';
/** Value of the `Idempotency-Key` header of a POST: printable ASCII, up to 255 characters. */
export const IdempotencyKey = z.string().min(8).max(255).regex(/^[\x21-\x7e]+$/);

/** Response lists are bounded as well: no response is an unbounded array. */
export const MAX_LIST = 1000;
export function list<T extends z.ZodType>(item: T, max = MAX_LIST): z.ZodArray<T> {
  return z.array(item).max(max);
}

// ---- query helpers: values arrive as strings, so numbers are coerced ----
export function qInt(min: number, max: number): z.ZodCoercedNumber {
  return z.coerce.number().int().min(min).max(max);
}
/** Query flag: `?dry_run=true`. */
export const QueryFlag = z.enum(['true', 'false']);

export const DateRangeQuery = {
  from: Timestamp.optional(),
  to: Timestamp.optional(),
} as const;

/**
 * Objects that travel in both directions (a settings document read with GET and written with PUT) are built by a
 * factory taking the mode: `req` rejects unknown keys, `res` tolerates additions of a newer server.
 */
export type Mode = 'req' | 'res';
export function obj<S extends z.ZodRawShape>(
  mode: Mode,
  shape: S,
): z.ZodObject<S, z.core.$strict> | z.ZodObject<S, z.core.$strip> {
  return mode === 'req' ? z.strictObject(shape) : z.object(shape);
}

export const Scalar = z.union([text(2000), z.number().min(-1e15).max(1e15), z.boolean(), z.null()]);
export type Scalar = z.infer<typeof Scalar>;

/** A record with a bounded number of keys (zod cannot bound it in the type; the refine is the bound). */
export function boundedRecord<V extends z.ZodType>(value: V, maxKeys = 100): z.ZodRecord<z.ZodString, V> {
  // The refine returns the same schema type; keys are bounded in length as well.
  return z.record(text(100, 1), value).check(
    z.refine((o) => Object.keys(o).length <= maxKeys, { message: `at most ${maxKeys} keys` }),
  );
}

/** Free-form but bounded JSON used for audit diffs and event payloads: scalars, lists of scalars, one nested level. */
const Leaf = z.union([Scalar, z.array(Scalar).max(100)]);
export const JsonPayload = boundedRecord(z.union([Leaf, boundedRecord(Leaf)]), 100);
export type JsonPayload = z.infer<typeof JsonPayload>;

/** Opaque id used where the spec names an object without fixing its type (`actor`, `object` filters). */
export const NoContent = z.undefined();

/** Rolled-up state of a service in an environment (dots on the map, WebSocket service.state). The list is derived from the screens. */
export const SERVICE_STATES = ['ok', 'warning', 'critical', 'no_data', 'maintenance'] as const;
export const ServiceState = z.enum(SERVICE_STATES);
export type ServiceState = z.infer<typeof ServiceState>;

/** State of a status page entry / incident status-page update (DATA_MODEL status_updates.state). */
export const STATUS_UPDATE_STATES = ['investigating', 'identified', 'monitoring', 'resolved', 'maintenance'] as const;
export const StatusUpdateState = z.enum(STATUS_UPDATE_STATES);
export type StatusUpdateState = z.infer<typeof StatusUpdateState>;

/** True when `to` is strictly after `from`; both are ISO timestamps with an offset. */
export function isAfter(from: string, to: string): boolean {
  return Date.parse(to) > Date.parse(from);
}

/** Secret token of a heartbeat check (it is part of the ping URL). Issued by the server. */
export const HeartbeatToken = text(128, 1).regex(/^[A-Za-z0-9_-]+$/);

export const AGENT_STATUSES = ['online', 'offline'] as const;
export const AgentStatusValue = z.enum(AGENT_STATUSES);

export const BoundedNumber = z.number().min(-1e15).max(1e15);
/** `HH:MM`, 24-hour. */
export const ClockTime = z.string().length(5).regex(/^([01]\d|2[0-3]):[0-5]\d$/);
/** 6-digit code (email confirmation, TOTP). */
export const SixDigitCode = z.string().length(6).regex(/^\d{6}$/);
