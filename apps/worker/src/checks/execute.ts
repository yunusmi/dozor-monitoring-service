// One run of one check, INSIDE the isolated thread (src/runner/child.ts): the task goes in, the result row and the state for the next
// run come out. The checkers apply the network profile of the task (the cloud: public addresses only) to every address they dial,
// also after redirects, and resolve every name through the public resolvers of the profile, never the resolver of the machine
// (network.ts profileDns, T-355). Never throws: a fault of the runner is a result of its own (internal_error, no_data).
import {
  type Dialer,
  type DnsTransport,
  type NetworkPolicy,
  type ProbeEnv,
  createNetworkPolicy,
  nodeDialer,
  nodeDnsTransport,
  runDnsCheck,
  runHttpCheck,
  runSslCheck,
  runTcpCheck,
  systemClock,
  toDnsConfig,
  toHttpConfig,
  toSslConfig,
  toTcpConfig,
  type ContractConfig,
} from '@dozor/checkers/cloud';
import type { Dial } from '@dozor/checkers/data-shared';
import { runKafka } from '@dozor/checkers/kafka';
import { runK8s } from '@dozor/checkers/k8s';
import { type ApproveAddress, runNode } from '@dozor/checkers/node';
import { POSTGRES_CODE_SUBJECTS, runPostgres } from '@dozor/checkers/postgres';
import { RABBIT_CODE_SUBJECTS, type RabbitState, runRabbit } from '@dozor/checkers/rabbitmq';
import { REDIS_CODE_SUBJECTS, type RedisState, runRedis } from '@dozor/checkers/redis';
import { CloudGate, type DialReason, profileDns } from './network.ts';
import { type RawRun, runnerResult, toRunResult } from './result.ts';
import {
  dnsRules,
  httpRules,
  K8S_RULES,
  KAFKA_RULES,
  maxStateGapMs,
  NODE_RULES,
  RABBIT_LIMITS,
  RABBIT_POLICY,
  REDIS_POLICY,
  SECRET_IN_HEADER,
  SSL_RULES,
  TLS_MIN_VERSION,
} from './rules.ts';
import type { CheckTask, CloudKind, TaskOutput } from './task.ts';

class MissingSecret extends Error {
  constructor() {
    super('secret_missing');
  }
}

/** Records the last refusal of the gate in this run. */
class DialRecorder {
  reason: DialReason | null = null;
  readonly #gate: CloudGate;

  constructor(gate: CloudGate) {
    this.#gate = gate;
  }

  /** postgres, redis, rabbitmq: a refusal of the policy is `network_denied`, a name that is not there `dial_failed`. */
  readonly dial: Dial = async (target, signal) => {
    const decision = await this.#gate.decide(target.host, target.port, signal);
    if (decision.ok) return { ok: true, address: decision.address };
    this.reason = decision.reason;
    if (decision.reason === 'denied') return { ok: false };
    throw new Error(decision.reason);
  };

  /** kafka, k8s, node: null is `address_refused`, a rejection `address_unavailable`. */
  readonly approve: ApproveAddress = async (target, signal) => {
    const decision = await this.#gate.decide(target.host, target.port, signal);
    if (decision.ok) return decision.address;
    this.reason = decision.reason;
    if (decision.reason === 'denied') return null;
    throw new Error(decision.reason);
  };
}

interface Context {
  readonly task: CheckTask;
  readonly signal: AbortSignal;
  readonly recorder: DialRecorder;
  readonly policy: NetworkPolicy;
  readonly dns: DnsTransport;
  readonly dialer: Dialer;
}

/** The network of a run: real sockets and c-ares (under the public resolvers of the profile). Tests give fakes. */
export interface RunNetwork {
  /** What the public resolvers of the profile are asked over (network.ts profileDns). */
  readonly direct: DnsTransport;
  /** The dialer of the HTTP, SSL and TCP checkers. */
  readonly dialer: Dialer;
}

const REAL_NETWORK: RunNetwork = Object.freeze({ direct: nodeDnsTransport, dialer: nodeDialer });

interface Ran {
  readonly raw: RawRun;
  readonly state: unknown;
}

function probeEnv(context: Context): ProbeEnv {
  return {
    clock: systemClock,
    dns: context.dns,
    dialer: context.dialer,
    policy: context.policy,
    families: [4, 6],
    hideForbiddenNames: context.task.network.hideForbiddenNames,
    trust: { kind: 'system' },
  };
}

const dataClock = { now: () => Date.now() };

const secretOf = (task: CheckTask, name: string): string | undefined =>
  Object.prototype.hasOwnProperty.call(task.secrets, name) ? task.secrets[name] : undefined;
const optionalSecret = (task: CheckTask, ref: unknown): string | undefined =>
  isRef(ref) ? secretOf(task, ref.secret) : undefined;
/** kafka, k8s, node: null exactly when the config names no secret (they refuse a value without a reference). */
const secretOrNull = (task: CheckTask, ref: unknown): string | null => (isRef(ref) ? (secretOf(task, ref.secret) ?? '') : null);
const isRef = (value: unknown): value is { readonly secret: string } =>
  typeof value === 'object' && value !== null && 'secret' in value && typeof value.secret === 'string';
const field = (config: unknown, name: string): unknown =>
  typeof config === 'object' && config !== null ? (config as Record<string, unknown>)[name] : undefined;

type Run = (context: Context) => Promise<Ran>;

const RUNS: { readonly [K in CloudKind]: Run } = {
  http: async ({ task, signal, ...context }) => {
    if (task.baseUrl === null) return { raw: { family: 'runner', kind: 'http', code: 'base_url_missing', params: {} }, state: null };
    let config;
    try {
      // the header rule of the API (rules.ts SECRET_IN_HEADER): a value it refuses at save time cannot be sent here either
      config = toHttpConfig(
        task.config as ContractConfig['http'],
        task.baseUrl,
        (name) => {
          const value = secretOf(task, name);
          if (value === undefined) throw new MissingSecret();
          return value;
        },
        SECRET_IN_HEADER,
      );
    } catch (error) {
      if (error instanceof MissingSecret) return { raw: { family: 'runner', kind: 'http', code: 'secret_missing', params: { field: 'headers' } }, state: null };
      throw error;
    }
    const options = { ...httpRules(task.network.urlVia), timeoutMs: task.timeoutMs, signal };
    const result = await runHttpCheck(probeEnv({ task, signal, ...context }), config, options);
    return { raw: { family: 'cloud', kind: 'http', result }, state: null };
  },
  ssl: async (context) => {
    const { task, signal } = context;
    const result = await runSslCheck(probeEnv(context), toSslConfig(task.config as ContractConfig['ssl']), { ...SSL_RULES, timeoutMs: task.timeoutMs, signal });
    return { raw: { family: 'cloud', kind: 'ssl', result }, state: null };
  },
  dns: async (context) => {
    const { task, signal } = context;
    const options = { ...dnsRules(task.network.dnsResolver), timeoutMs: task.timeoutMs, signal };
    const result = await runDnsCheck(probeEnv(context), toDnsConfig(task.config as ContractConfig['dns']), options);
    return { raw: { family: 'cloud', kind: 'dns', result }, state: null };
  },
  tcp: async (context) => {
    const { task, signal } = context;
    const result = await runTcpCheck(probeEnv(context), toTcpConfig(task.config as ContractConfig['tcp']), { timeoutMs: task.timeoutMs, signal });
    return { raw: { family: 'cloud', kind: 'tcp', result }, state: null };
  },
  postgres: async ({ task, signal, recorder }) => {
    const { config } = task;
    const result = await runPostgres(
      config,
      { password: optionalSecret(task, field(config, 'password')), ca: optionalSecret(task, field(config, 'ca')) },
      { signal, clock: dataClock, dial: recorder.dial, timeoutMs: task.timeoutMs, tlsMinVersion: TLS_MIN_VERSION },
    );
    return { raw: { family: 'data', kind: 'postgres', result, subjects: POSTGRES_CODE_SUBJECTS }, state: null };
  },
  redis: async ({ task, signal, recorder }) => {
    const { config } = task;
    const result = await runRedis(
      config,
      { password: optionalSecret(task, field(config, 'password')), ca: optionalSecret(task, field(config, 'ca')) },
      {
        signal,
        clock: dataClock,
        dial: recorder.dial,
        timeoutMs: task.timeoutMs,
        tlsMinVersion: TLS_MIN_VERSION,
        policy: REDIS_POLICY,
        // kept only from a result of this checker; it checks the source itself
        state: task.previous as RedisState | null,
      },
    );
    return { raw: { family: 'data', kind: 'redis', result, subjects: REDIS_CODE_SUBJECTS }, state: result.state };
  },
  rabbitmq: async ({ task, signal, recorder }) => {
    const { config } = task;
    const result = await runRabbit(
      config,
      { auth: optionalSecret(task, field(config, 'auth')), ca: optionalSecret(task, field(config, 'ca')) },
      {
        signal,
        clock: dataClock,
        dial: recorder.dial,
        timeoutMs: task.timeoutMs,
        tlsMinVersion: TLS_MIN_VERSION,
        policy: RABBIT_POLICY,
        limits: { ...RABBIT_LIMITS, maxStateGapMs: maxStateGapMs(task.intervalS, task.timeoutMs) },
        state: task.previous as RabbitState | null,
      },
    );
    return { raw: { family: 'data', kind: 'rabbitmq', result, subjects: RABBIT_CODE_SUBJECTS }, state: result.state };
  },
  kafka: async ({ task, signal, recorder }) => {
    const { config } = task;
    const result = await runKafka(config, {
      timeoutMs: task.timeoutMs,
      approve: recorder.approve,
      signal,
      auth: secretOrNull(task, field(config, 'auth')),
      ca: secretOrNull(task, field(config, 'ca')),
      rules: KAFKA_RULES,
    });
    return { raw: { family: 'infra', kind: 'kafka', result }, state: result.state };
  },
  k8s: async ({ task, signal, recorder }) => {
    const { config } = task;
    const ref = field(config, 'token');
    const token = isRef(ref) ? secretOf(task, ref.secret) : undefined;
    // the checker would call an empty token options_invalid: a secret without a value is secret_missing
    if (token === undefined || token === '') return { raw: { family: 'runner', kind: 'k8s', code: 'secret_missing', params: { field: 'token' } }, state: null };
    const result = await runK8s(config, {
      timeoutMs: task.timeoutMs,
      approve: recorder.approve,
      signal,
      token,
      ca: secretOrNull(task, field(config, 'ca')),
      nowMs: task.nowMs,
      previous: task.previous,
      rules: K8S_RULES,
    });
    return { raw: { family: 'infra', kind: 'k8s', result }, state: result.state };
  },
  node: async ({ task, signal, recorder }) => {
    const { config } = task;
    const result = await runNode(config, {
      timeoutMs: task.timeoutMs,
      approve: recorder.approve,
      signal,
      ca: secretOrNull(task, field(config, 'ca')),
      nowMs: task.nowMs,
      previous: task.previous,
      rules: { ...NODE_RULES, maxSampleAgeMs: maxStateGapMs(task.intervalS, task.timeoutMs) },
    });
    return { raw: { family: 'infra', kind: 'node', result }, state: result.state };
  },
};

/** Runs the checker of the task's kind. Never throws. */
export async function executeTask(task: CheckTask, signal: AbortSignal, network: RunNetwork = REAL_NETWORK): Promise<TaskOutput> {
  let recorder: DialRecorder | null = null;
  try {
    const run = RUNS[task.kind] as Run | undefined;
    if (run === undefined) return { result: runnerResult(null, 'check_not_runnable'), state: null };
    const gate = new CloudGate(task.network, network.direct);
    recorder = new DialRecorder(gate);
    const policy: NetworkPolicy = createNetworkPolicy(task.network.policy);
    const dns = profileDns(task.network, network.direct);
    const ran = await run({ task, signal, recorder, policy, dns, dialer: network.dialer });
    const result = toRunResult(ran.raw, recorder.reason);
    // cancelled by the signal: the parent stopped the run and does not use a result
    if (result === null) return { result: runnerResult(task.kind, 'internal_error', { reason: 'cancelled' }), state: null };
    return { result, state: ran.state };
  } catch {
    // the error of a checker that throws is not described: it may quote what the target sent
    return { result: toRunResult({ family: 'runner', kind: task.kind, code: 'internal_error', params: {} }, recorder?.reason ?? null) ?? runnerResult(task.kind, 'internal_error'), state: null };
  }
}
