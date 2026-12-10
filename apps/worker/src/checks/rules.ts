// PROVISIONAL RULE SETS of the cloud runner. The checkers take many rules whose answers are open questions of the owner (Q-47, Q-53,
// Q-59) and have no defaults on purpose. The cloud runs exactly ONE frozen set per group, chosen here; nothing else (no message, no
// row) can choose another. They follow the agent's set (apps/agent/src/checks/rules.ts) except where the cloud differs:
//  - the network is not the customer's: public addresses only, names of forbidden addresses look like names that do not exist,
//    https and host names only (Q-39);
//  - a DNS check without a resolver asks a public resolver, never the resolver of the machine (it knows internal names);
//  - every name a check gives is resolved through the public resolvers of the deployment (CLOUD_PROBE_RESOLVERS) and Dozor's own
//    addresses (CLOUD_PROBE_DENY_CIDRS) are refused like private ones: cloudNetwork() (T-355, README.md).
// When the owner answers, this file changes, nothing else.
import {
  type CloudProbeSettings,
  type DnsCheckOptions,
  type DnsServer,
  type HttpCheckOptions,
  MAX_HEADER_CHARS,
  type NetworkPolicySpec,
  type SecretInHeader,
  type SslCheckOptions,
} from '@dozor/checkers/cloud';
import type { KafkaRules } from '@dozor/checkers/kafka';
import type { K8sRules } from '@dozor/checkers/k8s';
import type { NodeRules, OutcomeRules } from '@dozor/checkers/node';
import type { TlsMinVersion } from '@dozor/checkers/postgres';
import type { RabbitLimits, RabbitPolicy } from '@dozor/checkers/rabbitmq';
import type { RedisPolicy } from '@dozor/checkers/redis';

export const RULES_STATUS = 'provisional: Q-47, Q-53, Q-59 are open' as const;

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

const MiB = 1024 * 1024;

/**
 * Q-53: how a stored secret becomes an HTTP header value. MUST equal SECRET_IN_HEADER of the API
 * (apps/api/src/modules/secrets/header-rule.ts), which refuses at save time what this rule could not send; rules.test.ts pins both.
 */
export const SECRET_IN_HEADER: SecretInHeader = 'exact';

/**
 * Q-86 (open): may the cloud send a credential without TLS (Redis password with tls false, RabbitMQ management over http://,
 * Postgres without ssl, Kafka SASL without TLS, a secret header over http://)? Interim: refuse, before any secret leaves the runner
 * (cleartext.ts), as the Kafka checker already does for SASL PLAIN.
 */
export type CleartextRule = 'refuse' | 'allow';
// widened on purpose: the code is written for both answers
export const CLEARTEXT_CREDENTIALS = 'refuse' as CleartextRule;

/** Q-53: oldest TLS version of every check that speaks TLS. */
export const TLS_MIN_VERSION: TlsMinVersion = 'TLSv1.2';

/** Where a cloud probe may connect: public addresses, any port. */
export const CLOUD_POLICY: NetworkPolicySpec = deepFreeze({ addresses: { kind: 'public_only' }, denyCidrs: [], ports: 'any' });

/** How a run sees the network. The cloud has one; tests of the runner give their own (a loopback server). */
export interface NetworkProfile {
  readonly policy: NetworkPolicySpec;
  /** cloud: https and host names only (Q-39). */
  readonly urlVia: 'cloud' | 'agent';
  /** true: a name of a forbidden address looks like a name that does not exist (nobody learns what the internal resolver knows). */
  readonly hideForbiddenNames: boolean;
  /** The resolver of a DNS check that names none. */
  readonly dnsResolver: string;
  /**
   * The public resolvers every name of a run is resolved through (CLOUD_PROBE_RESOLVERS), never the resolver of the machine.
   * Absent: DEFAULT_PROBE_RESOLVERS of @dozor/checkers/cloud (profiles built before T-355, tests).
   */
  readonly resolvers?: readonly DnsServer[];
}

export const CLOUD_NETWORK: NetworkProfile = deepFreeze({
  policy: CLOUD_POLICY,
  urlVia: 'cloud',
  hideForbiddenNames: true,
  dnsResolver: '1.1.1.1',
});

/**
 * The cloud network of a deployment: CLOUD_NETWORK with the deny list (Dozor's own addresses) and the public resolvers of its cloud
 * probe settings (WorkerConfig.cloudProbe). Plain data: it crosses into the check thread with every task.
 */
export function cloudNetwork(settings: CloudProbeSettings): NetworkProfile {
  return deepFreeze({
    ...CLOUD_NETWORK,
    policy: { ...CLOUD_POLICY, denyCidrs: [...new Set([...CLOUD_POLICY.denyCidrs, ...settings.denyCidrs])] },
    resolvers: settings.resolvers.map((server) => ({ address: server.address, port: server.port })),
  });
}

export function httpRules(urlVia: NetworkProfile['urlVia']): Omit<HttpCheckOptions, 'timeoutMs' | 'signal'> {
  return deepFreeze({
    rules: { statusForms: 'single_list_class', looseTextEquality: false, jsonPathWithoutEquals: 'exists', maxMsBound: 'inclusive' },
    redirects: { mode: 'follow', max: 10, allowDowngrade: false },
    body: { maxBytes: 10 * MiB, maxDecodedBytes: 10 * MiB, onExceeded: 'fail' },
    // no body is stored with a result: it is data of the customer
    previewMaxChars: 0,
    latencyEnds: 'headers',
    userAgent: 'Dozor',
    // what the contract allows to be saved is sent: a saved check must never be refused here
    maxHeaderChars: MAX_HEADER_CHARS,
    minTlsVersion: TLS_MIN_VERSION,
    url: { via: urlVia },
  });
}

export const SSL_RULES: Omit<SslCheckOptions, 'timeoutMs' | 'signal'> = deepFreeze({
  datesOf: 'leaf',
  failOn: ['self_signed', 'untrusted', 'host_mismatch', 'tls_version_old'],
  minTlsVersion: TLS_MIN_VERSION,
});

export function dnsRules(resolver: string): Omit<DnsCheckOptions, 'timeoutMs' | 'signal'> {
  return deepFreeze({ defaultResolver: { kind: 'server', resolver }, cidrMatch: 'all', maxMsBound: 'inclusive' });
}

/** Q-47. */
export const REDIS_POLICY: RedisPolicy = deepFreeze({ noTraffic: 'ok', unlimitedMemory: 'ok', hitRateWindow: 'between_runs' });

/** Q-47. */
export const RABBIT_POLICY: RabbitPolicy = deepFreeze({ queuesWithoutStats: 'ignore', emptyQueuesWithoutConsumers: 'ignore', brokerAlarm: 'fail' });
export const RABBIT_LIMITS: Omit<RabbitLimits, 'maxStateGapMs'> = deepFreeze({ maxQueues: 499, maxResponseBytes: 2 * MiB });

/** Q-59: a refused address is a setting of the cloud (no_data); denied alerts (an expired token must be seen). */
export const OUTCOME_RULES: OutcomeRules = deepFreeze({
  denied: 'fail',
  partlyDenied: 'fail',
  addressRefused: 'no_data',
  partlyUnreachable: 'fail',
  overLimit: 'no_data',
  unsupported: 'no_data',
});

/** Q-59. Lag at the threshold fails (BUSINESS_LOGIC 3, "greater or equal"); no password in clear text over the internet. */
export const KAFKA_RULES: KafkaRules = deepFreeze({
  atThreshold: 'fails',
  underReplicated: 'warning',
  expiredOffsets: 'count',
  missingOffset: 'no_data',
  groupsWithoutOffsets: 'no_data',
  noGroups: 'fail',
  allowPlainWithoutTls: CLEARTEXT_CREDENTIALS === 'allow',
  allowScramWithoutTls: false,
  outcomes: OUTCOME_RULES,
});

/** Q-59. Restarts strictly greater than the limit (K1); a selector that matches nothing fails. */
export const K8S_RULES: K8sRules = deepFreeze({
  readyScope: 'each',
  restartScope: 'pod',
  restartsAtLimit: 'passes',
  withoutDeployments: 'pods',
  scaledToZero: 'ok',
  nothingSelected: 'fail',
  deploymentSelector: null,
  failedPods: 'ignore',
  succeededPods: 'ignore',
  terminatingPods: 'ignore',
  ephemeralContainers: 'ignore',
  outcomes: OUTCOME_RULES,
});

/** Q-59. The first run without a CPU sample is judged without the CPU. */
export const NODE_RULES: Omit<NodeRules, 'maxSampleAgeMs'> = deepFreeze({
  ignoredFsTypes: ['tmpfs', 'devtmpfs', 'overlay', 'squashfs', 'ramfs', 'autofs', 'proc', 'sysfs', 'cgroup', 'cgroup2', 'nsfs', 'fuse.lxcfs', 'iso9660'],
  cpuIdleModes: ['idle', 'iowait'],
  cpuStepBackS: 1,
  withoutPreviousSample: 'skip_cpu',
  outcomes: OUTCOME_RULES,
});

// How old the state of the previous run may be and still count (RabbitMQ timers, node CPU sample): three intervals plus the
// timeout, at most a day (the checkers accept no more). The same derivation as the agent (apps/agent/src/checks/derived.ts).
const STATE_GAP_INTERVALS = 3;
const MAX_STATE_GAP_MS = 24 * 60 * 60_000;

export function maxStateGapMs(intervalS: number, timeoutMs: number): number {
  const derived = STATE_GAP_INTERVALS * intervalS * 1000 + timeoutMs;
  return Math.max(1, Math.min(MAX_STATE_GAP_MS, Math.round(derived)));
}
