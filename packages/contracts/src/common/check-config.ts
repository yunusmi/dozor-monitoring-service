// `checks.config` per kind (DATA_MODEL). Secrets are only ever referenced as `{secret: name}`.
// Defaults of DATA_MODEL are applied when a request is parsed (`req` mode); a response is never filled in.
import { z } from 'zod';
import { HeartbeatToken, Hostname, IanaTimeZone, Port, SecretName, Url, isCleanText, obj, text, withDefault, type Mode } from './primitives.ts';

const secretRef = (m: Mode) => obj(m, { secret: SecretName });

const Percent = z.int().min(0).max(100);
const PositiveMs = z.int().min(1).max(600_000);

// ---- http ----
export const HTTP_CHECK_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
export const MAX_PATH_LENGTH = 2048;
/**
 * Same rules as `validateHttpPath` of @dozor/core/checks: starts with one slash, no `//`, no whitespace, control or C1
 * characters, no backslash and no fragment.
 */
export const HttpPath = z
  .string()
  .min(1)
  .max(MAX_PATH_LENGTH)
  .check(z.refine((p) => p.startsWith('/') && !p.startsWith('//') && !/[\s\u0000-\u001f\u007f-\u009f\\#]/.test(p), { message: 'invalid path' }));
const HeaderName = z.string().min(1).max(100).regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/);
/** Header names whose literal value would be a credential: they take a secret reference instead. */
export const SENSITIVE_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'x-auth-token'] as const;
const isSensitiveHeader = (name: string): boolean => (SENSITIVE_HEADERS as readonly string[]).includes(name.toLowerCase());
const headerValue = z
  .string()
  .max(4096)
  .check(z.refine((v) => !/[\r\n]/.test(v) && isCleanText(v), { message: 'header value must be one clean line' }));
/** `{k, v}` a literal value, or `{k, secret, prefix?}` the value of a secret behind an optional prefix (`Bearer `). */
export const HttpHeader = (m: Mode) =>
  z.union([
    obj(m, { k: HeaderName, v: headerValue }).check(z.refine((h) => !isSensitiveHeader(h.k), { message: 'use a secret reference', path: ['v'] })),
    obj(m, { k: HeaderName, secret: SecretName, prefix: z.string().max(40).check(z.refine((v) => !/[\r\n]/.test(v) && isCleanText(v))).optional() }),
  ]);
/** Status: one code, a class (`2xx`) or a list of codes (open question Q-36). */
export const HttpStatusExpectation = z.union([
  z.int().min(100).max(599),
  z.string().length(3).regex(/^[1-5]xx$/),
  z.array(z.int().min(100).max(599)).min(1).max(20),
]);
export const HttpExpect = (m: Mode) =>
  obj(m, {
    status: HttpStatusExpectation,
    json_path: text(512, 1).optional(),
    equals: z.union([text(2000), z.number().min(-1e15).max(1e15), z.boolean()]).optional(),
    max_ms: PositiveMs.optional(),
  }).check(z.refine((e) => e.equals === undefined || e.json_path !== undefined, { message: 'equals needs json_path', path: ['equals'] }));
export const HttpConfig = (m: Mode) =>
  obj(m, {
    method: z.enum(HTTP_CHECK_METHODS),
    path: HttpPath,
    headers: z.array(HttpHeader(m)).max(50).optional(),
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
    db: text(63, 1),
    user: text(63, 1),
    password: secretRef(m),
    ssl: z.boolean(),
    reject_unauthorized: z.boolean(),
    ca: secretRef(m).optional(),
  });
export const RedisConfig = (m: Mode) =>
  obj(m, {
    host: Hostname,
    port: Port,
    password: secretRef(m).optional(),
    tls: z.boolean(),
    ca: secretRef(m).optional(),
    min_hit_rate: Percent.optional(),
    max_mem_pct: Percent.optional(),
  });
export const RabbitmqConfig = (m: Mode) =>
  obj(m, {
    mgmt_url: Url,
    auth: secretRef(m),
    vhost: text(255),
    queues: withDefault(m, text(255, 1), '*'),
    max_ready: withDefault(m, z.int().min(0).max(100_000_000), 1000),
    no_consumers_s: withDefault(m, z.int().min(0).max(604_800), 120),
  });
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
    sasl: z.enum(KAFKA_SASL).optional(),
    auth: secretRef(m).optional(),
    groups: text(255, 1),
    max_lag: withDefault(m, z.int().min(0).max(1_000_000_000), 5000),
  });
export const K8sConfig = (m: Mode) =>
  obj(m, {
    namespace: text(63, 1),
    selector: text(1024, 1),
    max_restarts_10m: withDefault(m, z.int().min(0).max(1000), 3),
  });

// ---- network ----
export const DNS_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS'] as const;
export const DnsConfig = (m: Mode) =>
  obj(m, {
    name: Hostname,
    type: withDefault(m, z.enum(DNS_TYPES), 'A'),
    resolver: Hostname.optional(),
    expect_cidr: text(64, 1).optional(),
    max_ms: PositiveMs.optional(),
  });
export const TcpConfig = (m: Mode) => obj(m, { host: Hostname, port: Port, banner: text(512, 1).optional() });

// ---- node (node-exporter) ----
/** `[warning, critical]` in percent. */
const ThresholdPair = z.tuple([Percent, Percent]).check(z.refine(([w, c]) => w <= c, { message: 'warning must not exceed critical' }));
/** CPU: the critical level may be absent (open question Q-08). */
const CpuThreshold = z.tuple([Percent, Percent.nullable()]).check(z.refine(([w, c]) => c === null || w <= c, { message: 'warning must not exceed critical' }));
export const NodeConfig = (m: Mode) =>
  obj(m, {
    url: Url,
    disk: withDefault(m, ThresholdPair, [80, 95]),
    mem: withDefault(m, ThresholdPair, [85, 95]),
    cpu: withDefault(m, CpuThreshold, [90, 98]),
  });

// ---- heartbeat ----
/**
 * The ping token is issued by the server and never accepted in a request. A response carries it only for roles that
 * may see the ping URL (the token is stored as a hash plus an encrypted copy, Q-42).
 */
const heartbeatToken = (m: Mode) => (m === 'res' ? { token: HeartbeatToken.optional() } : {});
export const HeartbeatConfig = (m: Mode) =>
  obj(m, {
    ...heartbeatToken(m),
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
 * interval or flapping window, so it takes its own shape.
 */
export function checkVariants<S extends z.ZodRawShape, H extends z.ZodRawShape = S>(m: Mode, shape: S, heartbeatShape?: H) {
  const hb = heartbeatShape ?? shape;
  return z.discriminatedUnion('kind', [
    obj(m, { ...shape, kind: z.literal('http'), config: CONFIGS.http(m) }),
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

/** The same variants for a change: `config` is optional (and, when sent, replaces the whole config). */
export function checkPatchVariants<S extends z.ZodRawShape, H extends z.ZodRawShape = S>(shape: S, heartbeatShape?: H) {
  const hb = heartbeatShape ?? shape;
  return z.discriminatedUnion('kind', [
    obj('req', { ...shape, kind: z.literal('http'), config: CONFIGS.http('req').optional() }),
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
