// PROVISIONAL RULE SETS. The checkers take many rules whose answers are open questions of the owner (Q-47, Q-53, Q-59) and
// have no defaults on purpose. The agent runs exactly ONE frozen set per group, chosen here and listed in the report of T-071;
// the server cannot send rules and no other combination is ever used. When the owner answers, this file changes, nothing else.
// Values that follow from the check itself (maxStateGapMs, maxSampleAgeMs) are derived in derived.ts, not chosen here.
import { MAX_HEADER_CHARS, type HttpCheckOptions, type DnsCheckOptions, type SslCheckOptions } from '@dozor/checkers/cloud';
import type { KafkaRules } from '@dozor/checkers/kafka';
import type { K8sRules } from '@dozor/checkers/k8s';
import type { NodeRules, OutcomeRules } from '@dozor/checkers/node';
import type { RabbitLimits, RabbitPolicy } from '@dozor/checkers/rabbitmq';
import type { RedisPolicy } from '@dozor/checkers/redis';
import type { TlsMinVersion } from '@dozor/checkers/postgres';

export const RULES_STATUS = 'provisional: Q-47, Q-53, Q-59 are open' as const;

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

const MiB = 1024 * 1024;

/** Q-53: oldest TLS version of every check that speaks TLS (HTTPS, SSL, Postgres, Redis, RabbitMQ). */
export const TLS_MIN_VERSION: TlsMinVersion = 'TLSv1.2';

/** Q-53: what the cloud checks decided as fixed values are taken over; parameters without defaults are chosen here. */
export const HTTP_RULES: Omit<HttpCheckOptions, 'timeoutMs' | 'signal'> = deepFreeze({
  rules: { statusForms: 'single_list_class', looseTextEquality: false, jsonPathWithoutEquals: 'exists', maxMsBound: 'inclusive' },
  redirects: { mode: 'follow', max: 10, allowDowngrade: false },
  body: { maxBytes: 10 * MiB, maxDecodedBytes: 10 * MiB, onExceeded: 'fail' },
  // no body preview leaves the agent: it is data of the customer
  previewMaxChars: 0,
  latencyEnds: 'headers',
  userAgent: 'Dozor-Agent',
  // what the contract allows to be saved is sent: a saved check must never be refused here
  maxHeaderChars: MAX_HEADER_CHARS,
  minTlsVersion: TLS_MIN_VERSION,
  // http://, IP literals and `_` in names are allowed through an agent (Q-39, Q-51)
  url: { via: 'agent' },
});

/** Q-53: how a pasted secret becomes a header value. */
export const SECRET_IN_HEADER = 'exact' as const;

export const SSL_RULES: Omit<SslCheckOptions, 'timeoutMs' | 'signal'> = deepFreeze({
  datesOf: 'leaf',
  failOn: ['self_signed', 'untrusted', 'host_mismatch', 'tls_version_old'],
  minTlsVersion: TLS_MIN_VERSION,
});

export const DNS_RULES: Omit<DnsCheckOptions, 'timeoutMs' | 'signal'> = deepFreeze({
  // the agent answers what the resolver of its machine knows (the reason `machine` exists)
  defaultResolver: { kind: 'machine' },
  cidrMatch: 'all',
  maxMsBound: 'inclusive',
});

/** Q-53: names that resolve to a forbidden address are shown as refused, not hidden (the network is the customer's own). */
export const HIDE_FORBIDDEN_NAMES = false;

/** Q-47. */
export const REDIS_POLICY: RedisPolicy = deepFreeze({ noTraffic: 'ok', unlimitedMemory: 'ok', hitRateWindow: 'between_runs' });

/** Q-47. */
export const RABBIT_POLICY: RabbitPolicy = deepFreeze({ queuesWithoutStats: 'ignore', emptyQueuesWithoutConsumers: 'ignore', brokerAlarm: 'fail' });
export const RABBIT_LIMITS: Omit<RabbitLimits, 'maxStateGapMs'> = deepFreeze({ maxQueues: 499, maxResponseBytes: 2 * MiB });

/** Q-59: what it means when a target cannot be judged. Denied alerts (an expired token must be seen), limits of the agent do not. */
export const OUTCOME_RULES: OutcomeRules = deepFreeze({
  denied: 'fail',
  partlyDenied: 'fail',
  addressRefused: 'no_data',
  partlyUnreachable: 'fail',
  overLimit: 'no_data',
  unsupported: 'no_data',
});

/** Q-59. Lag at the threshold fails (BUSINESS_LOGIC 3, "greater or equal"); no password in clear text. */
export const KAFKA_RULES: KafkaRules = deepFreeze({
  atThreshold: 'fails',
  underReplicated: 'warning',
  expiredOffsets: 'count',
  missingOffset: 'no_data',
  groupsWithoutOffsets: 'no_data',
  noGroups: 'fail',
  allowPlainWithoutTls: false,
  allowScramWithoutTls: false,
  outcomes: OUTCOME_RULES,
});

/** Q-59. Restarts strictly greater than the limit (K1); a selector that matches nothing fails (a typo must not stay green). */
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

/** Q-59. The first run without a CPU sample is judged without the CPU (skip_cpu); the agent keeps the sample in memory. */
export const NODE_RULES: Omit<NodeRules, 'maxSampleAgeMs'> = deepFreeze({
  ignoredFsTypes: ['tmpfs', 'devtmpfs', 'overlay', 'squashfs', 'ramfs', 'autofs', 'proc', 'sysfs', 'cgroup', 'cgroup2', 'nsfs', 'fuse.lxcfs', 'iso9660'],
  cpuIdleModes: ['idle', 'iowait'],
  cpuStepBackS: 1,
  withoutPreviousSample: 'skip_cpu',
  outcomes: OUTCOME_RULES,
});

/** Everything above, for the report and for the test that pins it. */
export const PROVISIONAL_RULES = deepFreeze({
  status: RULES_STATUS,
  tlsMinVersion: TLS_MIN_VERSION,
  http: HTTP_RULES,
  secretInHeader: SECRET_IN_HEADER,
  ssl: SSL_RULES,
  dns: DNS_RULES,
  hideForbiddenNames: HIDE_FORBIDDEN_NAMES,
  redis: REDIS_POLICY,
  rabbitmq: { policy: RABBIT_POLICY, limits: RABBIT_LIMITS },
  outcomes: OUTCOME_RULES,
  kafka: KAFKA_RULES,
  k8s: K8S_RULES,
  node: NODE_RULES,
});
