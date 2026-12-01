// `checks.config` per kind (DATA_MODEL). Secrets are only ever referenced as `{secret: name}`.
import { z } from 'zod';
import { HeartbeatToken, Hostname, Port, SecretName, Url, obj, text, type Mode } from './primitives.ts';

const secretRef = (m: Mode) => obj(m, { secret: SecretName });

const Percent = z.int().min(0).max(100);
const PositiveMs = z.int().min(1).max(600_000);

// ---- http ----
export const HTTP_CHECK_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
/** Starts with one slash, no whitespace, control characters or `#` (the same rules as the core validation). */
export const HttpPath = text(2048, 1).regex(/^\/(?!\/)[^\s#\u0000-\u001f\u007f]*$/);
const HeaderName = text(100, 1).regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/);
/** A header value is a literal or a secret reference (an `Authorization` header, for one). */
const headerValue = (m: Mode) => z.union([text(4096), secretRef(m)]);
export const HttpHeader = (m: Mode) => obj(m, { k: HeaderName, v: headerValue(m) });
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
    port: Port.default(443),
    warn_days: z.int().min(0).max(3650).default(14),
    crit_days: z.int().min(0).max(3650).default(3),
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
    queues: text(255, 1),
    max_ready: z.int().min(0).max(100_000_000),
    no_consumers_s: z.int().min(0).max(604_800),
  });
export const KAFKA_SASL = ['plain', 'scram-sha-256', 'scram-sha-512'] as const;
export const KafkaConfig = (m: Mode) =>
  obj(m, {
    brokers: z.array(text(300, 1)).min(1).max(50),
    sasl: z.enum(KAFKA_SASL).optional(),
    auth: secretRef(m).optional(),
    groups: text(255, 1),
    max_lag: z.int().min(0).max(1_000_000_000),
  });
export const K8sConfig = (m: Mode) =>
  obj(m, {
    namespace: text(63, 1),
    selector: text(1024, 1),
    max_restarts_10m: z.int().min(0).max(1000),
  });

// ---- network ----
export const DNS_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS'] as const;
export const DnsConfig = (m: Mode) =>
  obj(m, {
    name: Hostname,
    type: z.enum(DNS_TYPES),
    resolver: text(253, 1).optional(),
    expect_cidr: text(64, 1).optional(),
    max_ms: PositiveMs.optional(),
  });
export const TcpConfig = (m: Mode) => obj(m, { host: Hostname, port: Port, banner: text(512, 1).optional() });

// ---- node (node-exporter) ----
/** `[warning, critical]` in percent. */
const ThresholdPair = z.tuple([Percent, Percent]).check(z.refine(([w, c]) => w <= c, { message: 'warning must not exceed critical' }));
/** CPU: the critical level may be absent (open question Q-08). */
const CpuThreshold = z.tuple([Percent, Percent.nullable()]);
export const NodeConfig = (m: Mode) =>
  obj(m, { url: Url, disk: ThresholdPair, mem: ThresholdPair, cpu: CpuThreshold });

// ---- heartbeat ----
export const HeartbeatConfig = (m: Mode) =>
  obj(m, {
    token: HeartbeatToken.optional(),
    cron: text(100, 9).regex(/^[0-9A-Za-z*/,?#LW\s-]+$/),
    tz: text(64, 1),
    grace_min: z.int().min(0).max(1440),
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


const cfg = <C extends z.ZodType>(config: C, optional: boolean): C | z.ZodOptional<C> => (optional ? config.optional() : config);

/** One variant per kind: `{kind, config, ...shape}`; the config schema is chosen by `kind` (a discriminated union). */
export function checkVariants<S extends z.ZodRawShape>(m: Mode, shape: S, optionalConfig = false) {
  return z.discriminatedUnion('kind', [
    obj(m, { ...shape, kind: z.literal('http'), config: cfg(CONFIGS.http(m), optionalConfig) }),
    obj(m, { ...shape, kind: z.literal('ssl'), config: cfg(CONFIGS.ssl(m), optionalConfig) }),
    obj(m, { ...shape, kind: z.literal('dns'), config: cfg(CONFIGS.dns(m), optionalConfig) }),
    obj(m, { ...shape, kind: z.literal('tcp'), config: cfg(CONFIGS.tcp(m), optionalConfig) }),
    obj(m, { ...shape, kind: z.literal('postgres'), config: cfg(CONFIGS.postgres(m), optionalConfig) }),
    obj(m, { ...shape, kind: z.literal('redis'), config: cfg(CONFIGS.redis(m), optionalConfig) }),
    obj(m, { ...shape, kind: z.literal('rabbitmq'), config: cfg(CONFIGS.rabbitmq(m), optionalConfig) }),
    obj(m, { ...shape, kind: z.literal('kafka'), config: cfg(CONFIGS.kafka(m), optionalConfig) }),
    obj(m, { ...shape, kind: z.literal('k8s'), config: cfg(CONFIGS.k8s(m), optionalConfig) }),
    obj(m, { ...shape, kind: z.literal('node'), config: cfg(CONFIGS.node(m), optionalConfig) }),
    obj(m, { ...shape, kind: z.literal('heartbeat'), config: cfg(CONFIGS.heartbeat(m), optionalConfig) }),
  ]);
}
