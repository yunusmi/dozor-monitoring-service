// `checks.config` per kind (DATA_MODEL). Secrets are only ever referenced as `{secret: name}`.
// Defaults of DATA_MODEL are applied when a request is parsed (`req` mode); a response is never filled in.
// A config that is saved must be runnable: what no checker could ever run is refused here, not at the first failure.
import { z } from 'zod';
import { hasControl, hasUnsafeSegments, isCidr, isForbiddenHeader, isHeaderText, isValidJsonPath } from './check-rules.ts';
import { DnsName, HttpsUrl, Hostname, IanaTimeZone, Port, SecretName, Url, obj, text, withDefault, type Mode } from './primitives.ts';

const secretRef = (m: Mode) => obj(m, { secret: SecretName });

const Percent = z.int().min(0).max(100);
const PositiveMs = z.int().min(1).max(600_000);
/** A short name (database, user, queue mask): not empty, no control character. */
const plainName = (max: number): z.ZodString => text(max, 1).check(z.refine((s) => !hasControl(s), { message: 'no control characters' }));

// ---- http ----
export const HTTP_CHECK_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
export const MAX_PATH_LENGTH = 2048;
/**
 * Same rules as `validateHttpPath` of @dozor/core/checks (starts with one slash, no `//`, no whitespace, control or C1
 * characters, no backslash, no fragment) and the `..` rule of joinEndpointUrl: no segment of the path (before `?`) is `.`
 * or `..`, also when percent-encoded any number of times.
 */
export const HttpPath = z
  .string()
  .min(1)
  .max(MAX_PATH_LENGTH)
  .check(
    z.refine(
      (p) => {
        if (!p.startsWith('/') || p.startsWith('//') || /[\s\u0000-\u001f\u007f-\u009f\\#]/.test(p)) return false;
        const mark = p.indexOf('?');
        return !hasUnsafeSegments(mark < 0 ? p : p.slice(0, mark));
      },
      { message: 'invalid path' },
    ),
  );
const HeaderName = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/)
  .check(z.refine((n) => !isForbiddenHeader(n), { message: 'the HTTP client sets this header itself' }));
/**
 * Header names whose literal value would be a credential: a check that is written takes a secret reference for them. An explicit
 * list, not the key rule of the log redactor (@dozor/crypto/redact): that rule is broad on purpose (`signature`, `email`, `sid`, ...),
 * which costs nothing in a log but would refuse ordinary literal headers of a check; and contracts depend on core and zod only.
 */
export const SENSITIVE_HEADERS = [
  'authorization',
  'cookie',
  'x-api-key',
  'x-auth-token',
  // T-435 (found during T-121): credential headers of common services (GitLab, Vault, Kong/Supabase, Google, ...).
  'private-token',
  'x-vault-token',
  'api-key',
  'apikey',
  'x-access-token',
  'x-goog-api-key',
] as const;
/**
 * The names refused before T-435. They stay refused on every parse; the later ones only where a check is written (HeaderRule), so a
 * stored check with such a literal header keeps loading (the worker's `CONFIGS[kind]('req')`, `Check`, the agent's sync) until it is
 * changed.
 */
const STORED_SENSITIVE_HEADERS: readonly string[] = ['authorization', 'cookie', 'x-api-key', 'x-auth-token'];
/** `-` and `_` do not matter: `X_Api_Key` and `Api_Key` are the same credential as `X-Api-Key` and `Api-Key`. */
const headerKey = (name: string): string => name.toLowerCase().replace(/[-_]/g, '');
const WRITTEN_SENSITIVE: ReadonlySet<string> = new Set(SENSITIVE_HEADERS.map(headerKey));
/** True when a check that is written must take a secret reference for this header name (any case, `-` or `_` alike). */
export const isSensitiveHeaderName = (name: string): boolean => WRITTEN_SENSITIVE.has(headerKey(name));
const isStoredSensitiveHeader = (name: string): boolean => STORED_SENSITIVE_HEADERS.includes(name.toLowerCase());
/**
 * Which names a literal header may not have: `write` (a check that is created, changed or test-run: isSensitiveHeaderName), `stored`
 * (a check as it is stored and loaded: the names before T-435 only).
 */
export type HeaderRule = 'write' | 'stored';
const headerValue = z.string().max(4096).check(z.refine(isHeaderText, { message: 'a header value is printable ASCII or latin-1, on one line' }));
/** `{k, v}` a literal value, or `{k, secret, prefix?}` the value of a secret behind an optional prefix (`Bearer `). */
export const HttpHeader = (m: Mode, rule: HeaderRule = 'stored') => {
  const refused = rule === 'write' ? isSensitiveHeaderName : isStoredSensitiveHeader;
  return z.union([
    obj(m, { k: HeaderName, v: headerValue }).check(z.refine((h) => !refused(h.k), { message: 'use a secret reference', path: ['v'] })),
    obj(m, { k: HeaderName, secret: SecretName, prefix: z.string().max(40).check(z.refine(isHeaderText, { message: 'invalid prefix' })).optional() }),
  ]);
};
/** Status: one code, a class (`2xx`) or a list of codes (open question Q-36). */
export const HttpStatusExpectation = z.union([
  z.int().min(100).max(599),
  z.string().length(3).regex(/^[1-5]xx$/),
  z.array(z.int().min(100).max(599)).min(1).max(20),
]);
/** The grammar of core (`$`, `.name`, `[0]`, `['name']`, `body.x`), at most 256 characters. */
export const JsonPathText = z.string().min(1).max(256).check(z.refine(isValidJsonPath, { message: 'not a valid JSON path' }));
export const HttpExpect = (m: Mode) =>
  obj(m, {
    status: HttpStatusExpectation,
    json_path: JsonPathText.optional(),
    gte: z.number().min(-1e15).max(1e15).optional(),
    lte: z.number().min(-1e15).max(1e15).optional(),
    equals: z.union([text(2000), z.number().min(-1e15).max(1e15), z.boolean()]).optional(),
    max_ms: PositiveMs.optional(),
  }).check(
    z.refine((e) => e.equals === undefined || e.json_path !== undefined, { message: 'equals needs json_path', path: ['equals'] }),
    z.refine((e) => (e.gte === undefined && e.lte === undefined) || e.json_path !== undefined, { message: 'bounds need json_path', path: ['json_path'] }),
    z.refine((e) => e.equals === undefined || (e.gte === undefined && e.lte === undefined), { message: 'bounds exclude equals', path: ['equals'] }),
    z.refine((e) => e.gte === undefined || e.lte === undefined || e.gte <= e.lte, { message: 'lte must be at least gte', path: ['lte'] }),
  );
/** `rule`: `stored` by default (loading a stored check); the builders of written checks below pass `write`. */
export const HttpConfig = (m: Mode, rule: HeaderRule = 'stored') =>
  obj(m, {
    method: z.enum(HTTP_CHECK_METHODS),
    path: HttpPath,
    headers: z.array(HttpHeader(m, rule)).max(50).optional(),
    expect: HttpExpect(m),
  });

// ---- ssl ----
export const SslConfig = (m: Mode) =>
  obj(m, {
    host: Hostname,
    port: withDefault(m, Port, 443),
    warn_days: withDefault(m, z.int().min(0).max(3650), 14),
    crit_days: withDefault(m, z.int().min(0).max(3650), 3),
  }).check(z.refine((c) => c.crit_days <= c.warn_days, { message: 'crit_days must not exceed warn_days', path: ['crit_days'] }));

// ---- databases and brokers ----
export const PostgresConfig = (m: Mode) =>
  obj(m, {
    host: Hostname,
    port: Port,
    db: plainName(63),
    user: plainName(63),
    password: secretRef(m),
    ssl: z.boolean(),
    reject_unauthorized: z.boolean(),
    ca: secretRef(m).optional(),
  });
/** A Redis ACL user name: no whitespace or control character (the AUTH command would split it). */
const RedisUser = text(128, 1).check(z.refine((s) => !/[\s\u0000-\u001f\u007f-\u009f]/.test(s), { message: 'invalid user name' }));
export const RedisConfig = (m: Mode) =>
  obj(m, {
    host: Hostname,
    port: Port,
    /** Redis 6 ACL user; without it the default user is used. It needs a password. */
    username: RedisUser.optional(),
    password: secretRef(m).optional(),
    tls: z.boolean(),
    ca: secretRef(m).optional(),
    reject_unauthorized: withDefault(m, z.boolean(), true),
    min_hit_rate: Percent.optional(),
    max_mem_pct: Percent.optional(),
  }).check(
    z.refine((c) => c.username === undefined || c.password !== undefined, { message: 'a user name needs a password', path: ['username'] }),
    z.refine((c) => c.ca === undefined || c.tls, { message: 'a CA is for a TLS connection', path: ['ca'] }),
  );
/** A management URL: http(s), no credentials, no query or fragment (it is joined with API paths). */
export const MgmtUrl = Url.check(z.refine((u) => !u.includes('?') && !u.includes('#'), { message: 'no query or fragment' }));
/** A RabbitMQ virtual host: not empty, not `.` or `..` (it becomes a path segment), no control character. */
export const Vhost = plainName(255).check(z.refine((v) => v !== '.' && v !== '..', { message: 'vhost may not be . or ..' }));
export const RabbitmqConfig = (m: Mode) =>
  obj(m, {
    mgmt_url: MgmtUrl,
    /** A `login` secret: `username:password` (the user name has no colon). */
    auth: secretRef(m),
    ca: secretRef(m).optional(),
    reject_unauthorized: withDefault(m, z.boolean(), true),
    vhost: Vhost,
    queues: withDefault(m, plainName(255), '*'),
    max_ready: withDefault(m, z.int().min(0).max(100_000_000), 1000),
    no_consumers_s: withDefault(m, z.int().min(0).max(604_800), 120),
  }).check(z.refine((c) => c.ca === undefined || c.mgmt_url.startsWith('https://'), { message: 'a CA is for an https URL', path: ['ca'] }));
export const KAFKA_SASL = ['plain', 'scram-sha-256', 'scram-sha-512'] as const;
/** `host:port`, no scheme and no credentials. */
export const KafkaBroker = z
  .string()
  .min(3)
  .max(260)
  .check(
    z.refine(
      (b) => {
        const i = b.lastIndexOf(':');
        const port = Number(b.slice(i + 1));
        return i > 0 && /^\d{1,5}$/.test(b.slice(i + 1)) && port >= 1 && port <= 65535 && Hostname.safeParse(b.slice(0, i).replace(/^\[|\]$/g, '')).success;
      },
      { message: 'broker must be host:port' },
    ),
  );
export const KafkaConfig = (m: Mode) =>
  obj(m, {
    brokers: z.array(KafkaBroker).min(1).max(50),
    tls: z.boolean(),
    ca: secretRef(m).optional(),
    /** K1: the check fails when fewer brokers answer. */
    min_brokers: z.int().min(1).max(50),
    /** `sasl` and `auth` come together; `auth` is a `login` secret: `username:password`. */
    sasl: z.enum(KAFKA_SASL).optional(),
    auth: secretRef(m).optional(),
    groups: text(255, 1),
    max_lag: withDefault(m, z.int().min(0).max(1_000_000_000), 5000),
    /** The second level of G2 (critical); not below `max_lag`. Without it there is one level. */
    crit_lag: z.int().min(0).max(1_000_000_000).optional(),
  }).check(
    z.refine((c) => c.min_brokers <= c.brokers.length, { message: 'min_brokers exceeds the number of brokers', path: ['min_brokers'] }),
    z.refine((c) => c.crit_lag === undefined || c.crit_lag >= c.max_lag, { message: 'crit_lag must not be below max_lag', path: ['crit_lag'] }),
    z.refine((c) => (c.sasl === undefined) === (c.auth === undefined), { message: 'sasl and auth go together', path: ['auth'] }),
    z.refine((c) => c.ca === undefined || c.tls, { message: 'a CA is for a TLS connection', path: ['ca'] }),
  );
/** A DNS label (RFC 1123): the namespace is one path segment of the API, so `.` and `..` are impossible. */
export const K8sNamespace = z.string().min(1).max(63).regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
/** A label selector as the checker reads it. */
const K8S_SELECTOR = /^[A-Za-z0-9._/=!,()<> -]+$/;
export const K8sConfig = (m: Mode) =>
  obj(m, {
    /** The API server: https only (the token must not travel over anything else), no query or fragment. */
    api_url: HttpsUrl.check(z.refine((u) => !u.includes('?') && !u.includes('#'), { message: 'no query or fragment' })),
    token: secretRef(m),
    ca: secretRef(m).optional(),
    namespace: K8sNamespace,
    selector: text(1024, 1).regex(K8S_SELECTOR),
    /** K1: the check fails when fewer than this percent of the wanted replicas are ready. */
    min_ready_pct: z.int().min(1).max(100),
    max_restarts_10m: withDefault(m, z.int().min(0).max(1000), 3),
  });

// ---- network ----
export const DNS_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS'] as const;
export const DnsConfig = (m: Mode) =>
  obj(m, {
    /** A name, not an IP address. */
    name: DnsName,
    type: withDefault(m, z.enum(DNS_TYPES), 'A'),
    resolver: Hostname.optional(),
    /** Only for A (an IPv4 block) and AAAA (an IPv6 block): a real CIDR without host bits. */
    expect_cidr: z.string().min(1).max(64).optional(),
    max_ms: PositiveMs.optional(),
  }).check(
    z.refine(
      (c) => c.expect_cidr === undefined || (c.type === 'A' && isCidr(c.expect_cidr, 4)) || (c.type === 'AAAA' && isCidr(c.expect_cidr, 6)),
      { message: 'expect_cidr is a CIDR of the family of the record type (A or AAAA only)', path: ['expect_cidr'] },
    ),
  );
export const TcpConfig = (m: Mode) => obj(m, { host: Hostname, port: Port, banner: text(512, 1).optional() });

// ---- node (node-exporter) ----
/** `[warning, critical]` in percent. */
const ThresholdPair = z.tuple([Percent, Percent]).check(z.refine(([w, c]) => w <= c, { message: 'warning must not exceed critical' }));
/** CPU: the critical level may be absent (open question Q-08). */
const CpuThreshold = z.tuple([Percent, Percent.nullable()]).check(z.refine(([w, c]) => c === null || w <= c, { message: 'warning must not exceed critical' }));
export const NodeConfig = (m: Mode) =>
  obj(m, {
    url: Url,
    /** CA of an https url (private CA). */
    ca: secretRef(m).optional(),
    disk: withDefault(m, ThresholdPair, [80, 95]),
    mem: withDefault(m, ThresholdPair, [85, 95]),
    cpu: withDefault(m, CpuThreshold, [90, 98]),
  }).check(z.refine((c) => c.ca === undefined || c.url.startsWith('https://'), { message: 'a CA is for an https URL', path: ['ca'] }));

// ---- heartbeat ----
/**
 * The ping token is issued by the server and is neither accepted in a request nor returned by a read of the check (T-209): it is
 * stored as a hash plus an encrypted copy (Q-42) and shown only by GET /checks/{id}/heartbeat-url, which audits every reveal.
 */
export const HeartbeatConfig = (m: Mode) =>
  obj(m, {
    cron: text(100, 9).regex(/^[0-9A-Za-z*/,?#LW\s-]+$/),
    tz: IanaTimeZone,
    grace_min: withDefault(m, z.int().min(0).max(1440), 15),
  });

/** Every config schema by kind; the discriminated unions of the check are built from it. */
export const CONFIGS = {
  http: HttpConfig,
  ssl: SslConfig,
  dns: DnsConfig,
  tcp: TcpConfig,
  postgres: PostgresConfig,
  redis: RedisConfig,
  rabbitmq: RabbitmqConfig,
  kafka: KafkaConfig,
  k8s: K8sConfig,
  node: NodeConfig,
  heartbeat: HeartbeatConfig,
} as const;

/**
 * One variant per kind: `{kind, config, ...shape}` (a discriminated union). A heartbeat has no probe locations,
 * interval or flapping window, so it takes its own shape. `req` is a check that is written (create, test run): the `write` header rule;
 * `res` is a stored one: the `stored` rule.
 */
export function checkVariants<S extends z.ZodRawShape, H extends z.ZodRawShape = S>(m: Mode, shape: S, heartbeatShape?: H) {
  const hb = heartbeatShape ?? shape;
  return z.discriminatedUnion('kind', [
    obj(m, { ...shape, kind: z.literal('http'), config: HttpConfig(m, m === 'req' ? 'write' : 'stored') }),
    obj(m, { ...shape, kind: z.literal('ssl'), config: CONFIGS.ssl(m) }),
    obj(m, { ...shape, kind: z.literal('dns'), config: CONFIGS.dns(m) }),
    obj(m, { ...shape, kind: z.literal('tcp'), config: CONFIGS.tcp(m) }),
    obj(m, { ...shape, kind: z.literal('postgres'), config: CONFIGS.postgres(m) }),
    obj(m, { ...shape, kind: z.literal('redis'), config: CONFIGS.redis(m) }),
    obj(m, { ...shape, kind: z.literal('rabbitmq'), config: CONFIGS.rabbitmq(m) }),
    obj(m, { ...shape, kind: z.literal('kafka'), config: CONFIGS.kafka(m) }),
    obj(m, { ...shape, kind: z.literal('k8s'), config: CONFIGS.k8s(m) }),
    obj(m, { ...shape, kind: z.literal('node'), config: CONFIGS.node(m) }),
    obj(m, { ...hb, kind: z.literal('heartbeat'), config: CONFIGS.heartbeat(m) }),
  ]);
}

/**
 * The same variants for a change: `config` is optional (and, when sent, replaces the whole config, so it follows the `write` header
 * rule; a change without `config` keeps the stored one as it is).
 */
export function checkPatchVariants<S extends z.ZodRawShape, H extends z.ZodRawShape = S>(shape: S, heartbeatShape?: H) {
  const hb = heartbeatShape ?? shape;
  return z.discriminatedUnion('kind', [
    obj('req', { ...shape, kind: z.literal('http'), config: HttpConfig('req', 'write').optional() }),
    obj('req', { ...shape, kind: z.literal('ssl'), config: CONFIGS.ssl('req').optional() }),
    obj('req', { ...shape, kind: z.literal('dns'), config: CONFIGS.dns('req').optional() }),
    obj('req', { ...shape, kind: z.literal('tcp'), config: CONFIGS.tcp('req').optional() }),
    obj('req', { ...shape, kind: z.literal('postgres'), config: CONFIGS.postgres('req').optional() }),
    obj('req', { ...shape, kind: z.literal('redis'), config: CONFIGS.redis('req').optional() }),
    obj('req', { ...shape, kind: z.literal('rabbitmq'), config: CONFIGS.rabbitmq('req').optional() }),
    obj('req', { ...shape, kind: z.literal('kafka'), config: CONFIGS.kafka('req').optional() }),
    obj('req', { ...shape, kind: z.literal('k8s'), config: CONFIGS.k8s('req').optional() }),
    obj('req', { ...shape, kind: z.literal('node'), config: CONFIGS.node('req').optional() }),
    obj('req', { ...hb, kind: z.literal('heartbeat'), config: CONFIGS.heartbeat('req').optional() }),
  ]);
}

/** Checks an agent can run: every kind except heartbeat (a heartbeat is passive, nothing runs it). */
export function agentCheckVariants<S extends z.ZodRawShape>(shape: S) {
  return z.discriminatedUnion('kind', [
    obj('res', { ...shape, kind: z.literal('http'), config: CONFIGS.http('res') }),
    obj('res', { ...shape, kind: z.literal('ssl'), config: CONFIGS.ssl('res') }),
    obj('res', { ...shape, kind: z.literal('dns'), config: CONFIGS.dns('res') }),
    obj('res', { ...shape, kind: z.literal('tcp'), config: CONFIGS.tcp('res') }),
    obj('res', { ...shape, kind: z.literal('postgres'), config: CONFIGS.postgres('res') }),
    obj('res', { ...shape, kind: z.literal('redis'), config: CONFIGS.redis('res') }),
    obj('res', { ...shape, kind: z.literal('rabbitmq'), config: CONFIGS.rabbitmq('res') }),
    obj('res', { ...shape, kind: z.literal('kafka'), config: CONFIGS.kafka('res') }),
    obj('res', { ...shape, kind: z.literal('k8s'), config: CONFIGS.k8s('res') }),
    obj('res', { ...shape, kind: z.literal('node'), config: CONFIGS.node('res') }),
  ]);
}
