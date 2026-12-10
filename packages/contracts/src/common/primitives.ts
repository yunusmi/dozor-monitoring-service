// Shared primitives of every contract domain. Rules of the package:
//  - request objects are strict (an unknown key is an error), response objects tolerate additions (older mobile
//    clients keep working when the server adds a field);
//  - every string, array, record and number has an upper bound;
//  - transforms are used only where a query string must become a number (qInt); they convert to JSON Schema as their
//    input, and a schema never rewrites a string value (no trimming, no URL normalising).
import { z } from 'zod';

export const Uuid = z.uuid();
export type Uuid = z.infer<typeof Uuid>;

/** True when a string has no NUL, no lone surrogate (it would break JSON, Postgres text and logs). */
export function isCleanText(s: string): boolean {
  return !s.includes('\u0000') && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
}

export const MIN_TIMESTAMP_YEAR = 1970;
export const MAX_TIMESTAMP_YEAR = 9999;
export const MAX_FRACTION_DIGITS = 9;
function isBoundedTimestamp(s: string): boolean {
  const year = Number.parseInt(s.slice(0, 4), 10);
  if (!(year >= MIN_TIMESTAMP_YEAR && year <= MAX_TIMESTAMP_YEAR)) return false;
  const fraction = /\.(\d+)/.exec(s);
  if (fraction !== null && (fraction[1] ?? '').length > MAX_FRACTION_DIGITS) return false;
  return Number.isFinite(Date.parse(s));
}
/**
 * ISO 8601 with an explicit offset (`2026-12-01T10:00:00+03:00` or `...Z`). A bare local time is rejected; the year
 * is 1970..9999 and there are at most 9 fraction digits.
 */
export const Timestamp = z.iso.datetime({ offset: true }).max(40).check(z.refine(isBoundedTimestamp, { message: 'timestamp out of range' }));
export type Timestamp = z.infer<typeof Timestamp>;

export const SLUG_MIN_LENGTH = 3;
export const SLUG_MAX_LENGTH = 40;
/** Latin letters, digits and single hyphens (BUSINESS_LOGIC 1). Reserved names are checked by the server (core). */
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A name that could also be read as an id: refused wherever a path or body accepts "an id or a name". */
export const isUuidShaped = (s: string): boolean => UUID_SHAPE.test(s);
const notUuidShaped = { message: 'must not look like a uuid' } as const;
export const Slug = z
  .string()
  .min(SLUG_MIN_LENGTH)
  .max(SLUG_MAX_LENGTH)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .check(z.refine((s) => !isUuidShaped(s), notUuidShaped));

/** Environment key (`production`, `stage`): a slug without the minimal length of a company slug. */
export const EnvKey = z
  .string()
  .min(1)
  .max(SLUG_MAX_LENGTH)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .check(z.refine((s) => !isUuidShaped(s), notUuidShaped));

/** `{org}` in a path: the id or the slug of the company (API.md does not say which; both are accepted). */
export const OrgRef = z.union([Uuid, Slug]);

/**
 * A bounded string without NUL and lone surrogates; with `min >= 1` it is also not blank (not only whitespace).
 */
export function text(max: number, min = 0): z.ZodString {
  const base = z.string().min(min).max(max).check(z.refine(isCleanText, { message: 'invalid characters' }));
  return min >= 1 ? base.check(z.refine((s) => s.trim().length > 0, { message: 'must not be blank' })) : base;
}
export const Name = text(120, 1);
/** Name of a service in a place that also accepts an id (deploys). */
export const NameNotUuid = text(120, 1).check(z.refine((s) => !isUuidShaped(s), notUuidShaped));
export const Email = z.email().max(254);
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
/** One schema of an IANA time zone for every place that takes one. */
export const IanaTimeZone = text(64, 1).check(z.refine(isValidTimeZone, { message: 'unknown time zone' }));
export const Locale = z.enum(['ru', 'en']);

const LABEL = '[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?';
const DNS_NAME = new RegExp('^' + LABEL + '(?:\\.' + LABEL + ')*\\.?$');
// No leading zero in an octet: "010.1.1.1" is octal for some resolvers and decimal for others.
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = new RegExp('^' + OCTET + '(?:\\.' + OCTET + '){3}$');
const IPV6 = /^(?=(?:[^:]*:){2,7}[^:]*$)[0-9A-Fa-f:]+(?:\.\d{1,3}){0,3}$/;
export const isIpv4 = (h: string): boolean => IPV4.test(h);
export const isIpv6 = (h: string): boolean => h.length <= 45 && IPV6.test(h);
/**
 * A DNS name: labels of letters, digits, `_` and `-`. A name whose last label is a number or `0x...` is not a name: the
 * resolver reads it as an IPv4 address in a short, octal or hex form (`127.1`, `0x7f000001`), so it is refused.
 */
export const isDnsName = (h: string): boolean => h.length <= 253 && DNS_NAME.test(h) && !/(^|\.)(?:\d+|0x[0-9a-f]*)\.?$/i.test(h);
/** A DNS name, an IPv4 or an IPv6 address; no scheme, port, path, whitespace or userinfo. */
export const Hostname = z
  .string()
  .min(1)
  .max(253)
  .check(z.refine((h) => isIpv4(h) || isIpv6(h) || isDnsName(h), { message: 'invalid host name' }));
/** A DNS name only: an IP address is not a name (for a DNS check the name is what is asked for). */
export const DnsName = z.string().min(1).max(253).check(z.refine(isDnsName, { message: 'must be a DNS name, not an IP address' }));
export const Port = z.int().min(1).max(65535);

/** True when a URL string carries user[:password]@ before the host. */
export function hasUserinfo(s: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*@/.test(s);
}

// Whitespace, controls, C1, backslash and invisible characters. The URL parser would strip some of them silently
// ("http://a\nb.com/" becomes "http://ab.com/"), so a value that has one is refused, never repaired.
const URL_FORBIDDEN = /[\u0000-\u0020\u007f-\u00a0\\\u00ad\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u2064\u2066-\u206f\u3000\ufeff]/;
export const MAX_URL_LENGTH = 2048;

/**
 * A strict http(s) URL, as the same text that was sent: no whitespace or control character, no backslash, no userinfo,
 * no percent-encoding in the authority, a host and a port other than 0. `httpsOnly` also refuses http://.
 */
export function isStrictHttpUrl(raw: string, httpsOnly = false): boolean {
  if (raw.length === 0 || raw.length > MAX_URL_LENGTH || URL_FORBIDDEN.test(raw) || !isCleanText(raw)) return false;
  const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(raw)?.[1];
  if (authority === undefined || authority === '' || authority.includes('@') || authority.includes('%')) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && (httpsOnly || url.protocol !== 'http:')) return false;
  return url.hostname !== '' && url.port !== '0';
}
/**
 * The address of a service: `host[:port]` (DNS name, IPv4, IPv6 in brackets with an optional port, or bare) or a strict
 * http(s) URL. A connection string, another scheme, credentials, spaces, control characters: refused.
 */
export function isBaseAddress(raw: string): boolean {
  if (raw.length === 0 || raw.length > MAX_URL_LENGTH) return false;
  if (raw.includes('://')) return isStrictHttpUrl(raw);
  let host = raw;
  let port: string | null = null;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 0) return false;
    host = raw.slice(1, end);
    const rest = raw.slice(end + 1);
    if (rest !== '') {
      if (!rest.startsWith(':')) return false;
      port = rest.slice(1);
    }
  } else {
    const i = raw.lastIndexOf(':');
    if (i >= 0 && raw.indexOf(':') === i) {
      host = raw.slice(0, i);
      port = raw.slice(i + 1);
    }
  }
  if (port !== null && !(/^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) return false;
  return Hostname.safeParse(host).success;
}

/** http(s) URL, validated and kept exactly as sent (it is a plain string, nothing is normalised). */
export const Url = z.string().max(MAX_URL_LENGTH).check(z.refine((u) => isStrictHttpUrl(u), { message: 'not a plain http(s) URL without credentials' }));
export const HttpsUrl = z.string().max(MAX_URL_LENGTH).check(z.refine((u) => isStrictHttpUrl(u, true), { message: 'not a plain https URL without credentials' }));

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

/**
 * Source of an audit entry (DATA_MODEL audit_log.source). Q-62 answer 5 (T-152): `telegram` (a button of a Telegram message),
 * `push` (an action of a push notification), `system` (a job of the worker) next to the clients and the API.
 */
export const AUDIT_SOURCES = ['web', 'ios', 'android', 'api', 'telegram', 'push', 'system'] as const;
export const AuditSource = z.enum(AUDIT_SOURCES);

/** Limits that really occur in the product; every cap derived from them uses this table. */
export const LIMITS = {
  environments: 100,
  checkRunFrom: 20,
  policySteps: 20,
  policyRepeats: 20,
  layerMembers: 100,
  timelineRangeDays: 731,
} as const;
export const MAX_ENV_SCOPE = LIMITS.environments;
/** `null` = every environment; a list = only these ids; an empty list = none (never widens to "all"). */
export const EnvScope = z.array(Uuid).max(MAX_ENV_SCOPE).nullable();
export type EnvScope = z.infer<typeof EnvScope>;

export const CLOUD_REGIONS = ['fra', 'hel', 'msk'] as const;
/** A cloud probe region or `agent:<uuid>`. */
export const RunFrom = z.union([
  z.enum(CLOUD_REGIONS),
  z.string().max(42).regex(/^agent:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
]);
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
/** The shape of a secret name; the secret walker of the tests recognises a reference by it. */
export const SECRET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const SecretName = text(SECRET_NAME_MAX, 1).regex(SECRET_NAME_PATTERN);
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
/** A query integer: plain decimal digits only (no sign, space, exponent, empty string or leading zero). */
export function qInt(min: number, max: number) {
  return z.string().max(10).regex(/^(?:0|[1-9]\d{0,8})$/).transform((s) => Number(s)).pipe(z.number().int().min(min).max(max));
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
export type ObjOf<M extends Mode, S extends z.ZodRawShape> = M extends 'req' ? z.ZodObject<S, z.core.$strict> : z.ZodObject<S, z.core.$strip>;
export function obj<const M extends Mode, S extends z.ZodRawShape>(mode: M, shape: S): ObjOf<M, S>;
export function obj(mode: Mode, shape: z.ZodRawShape): z.ZodType {
  return mode === 'req' ? z.strictObject(shape) : z.object(shape);
}

/** A default that exists only on the way in (`req`): a response is returned as stored, nothing is filled in. */
export type WithDefault<M extends Mode, T extends z.ZodType> = M extends 'req' ? z.ZodDefault<T> : T;
export function withDefault<const M extends Mode, T extends z.ZodType>(
  mode: M,
  schema: T,
  value: z.core.util.NoUndefined<z.output<T>>,
): WithDefault<M, T>;
export function withDefault(mode: Mode, schema: z.ZodType, value: unknown): z.ZodType {
  return mode === 'req' ? schema.default(value as never) : schema;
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

/** Bounds of a stored JSON document (audit diff, AI summary with sources, event data). */
export const JSON_LIMITS = { depth: 8, nodes: 5000, keysPerObject: 200, itemsPerArray: 1000, stringLength: 20_000, keyLength: 100 } as const;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** A plain data object: its prototype is Object.prototype or null (not a class instance, Date, Map ...). */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * True when the value is a JSON object within JSON_LIMITS: finite numbers, clean strings, bounded depth, node count,
 * keys and array length. It walks with its own stack (no recursion, so no stack overflow at any depth) and counts
 * every node when it is queued, so the work is at most JSON_LIMITS.nodes steps whatever the input holds: a value
 * with 100,000 keys or 10,000 levels is refused after a few hundred reads.
 */
export function isBoundedJsonObject(value: unknown): value is JsonObject {
  if (!isPlainObject(value)) return false;
  let nodes = 1;
  const stack: { readonly v: unknown; readonly depth: number }[] = [{ v: value, depth: 1 }];
  const push = (v: unknown, depth: number): boolean => {
    nodes += 1;
    if (nodes > JSON_LIMITS.nodes || depth > JSON_LIMITS.depth) return false;
    stack.push({ v, depth });
    return true;
  };
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const { v, depth } = item;
    if (v === null || typeof v === 'boolean') continue;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return false;
    } else if (typeof v === 'string') {
      if (v.length > JSON_LIMITS.stringLength || !isCleanText(v)) return false;
    } else if (Array.isArray(v)) {
      if (v.length > JSON_LIMITS.itemsPerArray) return false;
      for (let i = 0; i < v.length; i++) if (!push(v[i], depth + 1)) return false;
    } else if (isPlainObject(v)) {
      let keys = 0;
      for (const k in v) {
        if (!Object.hasOwn(v, k)) continue;
        keys += 1;
        // An own "__proto__" key (JSON.parse creates one) would reach Object.prototype in a naive deep merge.
        if (k === '__proto__') return false;
        if (keys > JSON_LIMITS.keysPerObject || k.length === 0 || k.length > JSON_LIMITS.keyLength || !isCleanText(k)) return false;
        if (!push(v[k], depth + 1)) return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

/**
 * A JSON object of arbitrary shape within JSON_LIMITS (real documents: audit diffs, AI summaries with sources).
 * The bounds are checked first and iteratively; the value is never walked by a recursive parser.
 */
export const JsonPayload = z.unknown().refine((v): v is JsonObject => isBoundedJsonObject(v), { message: 'JSON document out of bounds' });
export type JsonPayload = JsonObject;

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

export const MAX_SECRET_VALUE_BYTES = 65_536;
function isWellFormedText(s: string): boolean {
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
}
/**
 * A secret value: 1..65,536 BYTES of UTF-8 (as @dozor/crypto), no lone surrogate and no NUL (a Postgres, Redis or
 * RabbitMQ password cannot hold one: it would be saved and never runnable). The length in characters is not the limit.
 */
export const SecretValue = z
  .string()
  .min(1)
  .max(MAX_SECRET_VALUE_BYTES)
  .check(
    z.refine((s) => isWellFormedText(s) && !s.includes('\u0000'), { message: 'invalid characters' }),
    z.refine((s) => new TextEncoder().encode(s).length <= MAX_SECRET_VALUE_BYTES, { message: 'at most 65536 bytes' }),
  );
