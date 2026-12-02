// One run of one check in one environment: the config of the contract, the secrets and the kept state go in, the result of
// the checker comes out as it is (RawRun). What the result means for the server is decided in results/map.ts, nowhere else.
import {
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
  type DnsCheckResult,
  type HttpCheckResult,
  type NetworkPolicy,
  type ProbeEnv,
  type SslCheckResult,
  type TcpCheckResult,
} from '@dozor/checkers/cloud';
import type { CodeSubject, CodeSubjects, Dial, Params } from '@dozor/checkers/data-shared';
import { runKafka } from '@dozor/checkers/kafka';
import { runK8s } from '@dozor/checkers/k8s';
import { runNode, type ApproveAddress, type CheckRun } from '@dozor/checkers/node';
import { POSTGRES_CODE_SUBJECTS, runPostgres } from '@dozor/checkers/postgres';
import { RABBIT_CODE_SUBJECTS, runRabbit, type RabbitState } from '@dozor/checkers/rabbitmq';
import { REDIS_CODE_SUBJECTS, runRedis, type RedisState } from '@dozor/checkers/redis';
import type { AgentCheck, CheckKind, CheckOf } from '../runtime/kinds.ts';
import { maxSampleAgeMs, maxStateGapMs } from './derived.ts';
import type { AddressGate, DialReason } from './network.ts';
import {
  DNS_RULES,
  HIDE_FORBIDDEN_NAMES,
  HTTP_RULES,
  K8S_RULES,
  KAFKA_RULES,
  NODE_RULES,
  RABBIT_LIMITS,
  RABBIT_POLICY,
  REDIS_POLICY,
  SECRET_IN_HEADER,
  SSL_RULES,
  TLS_MIN_VERSION,
} from './rules.ts';

export interface RunTarget {
  readonly env_id: string;
  readonly base_url: string | null;
}

export interface RunContext {
  readonly check: AgentCheck;
  readonly target: RunTarget;
  readonly signal: AbortSignal;
  /** The value of a secret for this environment; undefined when the agent has none. */
  readonly secret: (name: string) => string | undefined;
  /** What the previous run of this check in this environment left; null for none. */
  readonly previous: unknown;
  readonly nowMs: number;
  readonly gate: AddressGate;
}

/** A result of the data checkers (postgres, redis, rabbitmq). */
export interface DataResult {
  readonly ok: boolean;
  readonly latency_ms: number;
  readonly error: { readonly code: string; readonly params: Params } | null;
  readonly payload: unknown;
}

/** Codes of the agent itself, for a run that never reached a checker. */
export type AgentCode = 'base_url_missing' | 'secret_missing' | 'internal_error' | 'run_stuck';
export const AGENT_CODE_SUBJECTS: Readonly<Record<AgentCode, CodeSubject>> = Object.freeze({
  base_url_missing: 'configuration',
  secret_missing: 'configuration',
  internal_error: 'agent',
  run_stuck: 'agent',
});

export type RawRun =
  | { readonly family: 'cloud'; readonly kind: 'http'; readonly result: HttpCheckResult }
  | { readonly family: 'cloud'; readonly kind: 'ssl'; readonly result: SslCheckResult }
  | { readonly family: 'cloud'; readonly kind: 'dns'; readonly result: DnsCheckResult }
  | { readonly family: 'cloud'; readonly kind: 'tcp'; readonly result: TcpCheckResult }
  | {
      readonly family: 'data';
      readonly kind: 'postgres' | 'redis' | 'rabbitmq';
      readonly result: DataResult;
      readonly subjects: CodeSubjects<string>;
    }
  | { readonly family: 'infra'; readonly kind: 'kafka' | 'k8s' | 'node'; readonly result: CheckRun<unknown> }
  | { readonly family: 'agent'; readonly kind: CheckKind; readonly code: AgentCode; readonly params: Params };

export interface RunOutput {
  readonly raw: RawRun;
  /** State for the next run; null: keep the one there is. */
  readonly state: unknown;
  /** Why the address was not given, when it was not. */
  readonly dial: DialReason | null;
}

class MissingSecret extends Error {
  constructor() {
    super('secret_missing');
  }
}

/** Records the last refusal of the gate in this run. */
class DialRecorder {
  reason: DialReason | null = null;
  constructor(private readonly gate: AddressGate) {}

  /** For postgres, redis, rabbitmq: denied is `network_denied` (the agent), a name that is not there `dial_failed`. */
  readonly dial: Dial = async (target, signal) => {
    const decision = await this.gate.decide(target.host, target.port, signal);
    if (decision.ok) return { ok: true, address: decision.address };
    this.reason = decision.reason;
    if (decision.reason === 'denied') return { ok: false };
    throw new Error(decision.reason);
  };

  /** For kafka, k8s, node: null is `address_refused`, a rejection `address_unavailable`. */
  readonly approve: ApproveAddress = async (target, signal) => {
    const decision = await this.gate.decide(target.host, target.port, signal);
    if (decision.ok) return decision.address;
    this.reason = decision.reason;
    if (decision.reason === 'denied') return null;
    throw new Error(decision.reason);
  };
}

function probeEnv(policy: NetworkPolicy): ProbeEnv {
  return {
    clock: systemClock,
    dns: nodeDnsTransport,
    dialer: nodeDialer,
    policy,
    families: [4, 6],
    hideForbiddenNames: HIDE_FORBIDDEN_NAMES,
    trust: { kind: 'system' },
  };
}

const dataClock = { now: () => Date.now() };

type Run<K extends CheckKind> = (check: CheckOf<K>, context: RunContext, recorder: DialRecorder) => Promise<Omit<RunOutput, 'dial'>>;

const optionalSecret = (context: RunContext, ref: { readonly secret: string } | undefined): string | undefined =>
  ref === undefined ? undefined : context.secret(ref.secret);
/** For kafka, k8s, node: null exactly when the config names no secret (they refuse a value without a reference). */
const secretOrNull = (context: RunContext, ref: { readonly secret: string } | undefined): string | null =>
  ref === undefined ? null : (context.secret(ref.secret) ?? '');

const RUNS: { readonly [K in CheckKind]: Run<K> } = {
  http: async (check, context) => {
    if (context.target.base_url === null) return { raw: { family: 'agent', kind: 'http', code: 'base_url_missing', params: {} }, state: null };
    let config;
    try {
      config = toHttpConfig(
        check.config,
        context.target.base_url,
        (name) => {
          const value = context.secret(name);
          if (value === undefined) throw new MissingSecret();
          return value;
        },
        SECRET_IN_HEADER,
      );
    } catch (error) {
      if (error instanceof MissingSecret) return { raw: { family: 'agent', kind: 'http', code: 'secret_missing', params: { field: 'headers' } }, state: null };
      throw error;
    }
    const result = await runHttpCheck(probeEnv(context.gate.policy), config, { ...HTTP_RULES, timeoutMs: check.timeout_ms, signal: context.signal });
    return { raw: { family: 'cloud', kind: 'http', result }, state: null };
  },
  ssl: async (check, context) => {
    const result = await runSslCheck(probeEnv(context.gate.policy), toSslConfig(check.config), { ...SSL_RULES, timeoutMs: check.timeout_ms, signal: context.signal });
    return { raw: { family: 'cloud', kind: 'ssl', result }, state: null };
  },
  dns: async (check, context) => {
    const result = await runDnsCheck(probeEnv(context.gate.policy), toDnsConfig(check.config), { ...DNS_RULES, timeoutMs: check.timeout_ms, signal: context.signal });
    return { raw: { family: 'cloud', kind: 'dns', result }, state: null };
  },
  tcp: async (check, context) => {
    const result = await runTcpCheck(probeEnv(context.gate.policy), toTcpConfig(check.config), { timeoutMs: check.timeout_ms, signal: context.signal });
    return { raw: { family: 'cloud', kind: 'tcp', result }, state: null };
  },
  postgres: async (check, context, recorder) => {
    const { config } = check;
    const result = await runPostgres(
      config,
      { password: optionalSecret(context, config.password), ca: optionalSecret(context, config.ca) },
      { signal: context.signal, clock: dataClock, dial: recorder.dial, timeoutMs: check.timeout_ms, tlsMinVersion: TLS_MIN_VERSION },
    );
    return { raw: { family: 'data', kind: 'postgres', result, subjects: POSTGRES_CODE_SUBJECTS }, state: null };
  },
  redis: async (check, context, recorder) => {
    const { config } = check;
    const result = await runRedis(
      config,
      { password: optionalSecret(context, config.password), ca: optionalSecret(context, config.ca) },
      {
        signal: context.signal,
        clock: dataClock,
        dial: recorder.dial,
        timeoutMs: check.timeout_ms,
        tlsMinVersion: TLS_MIN_VERSION,
        policy: REDIS_POLICY,
        // kept only from a result of this checker; it checks the source itself. A lost state is the first run of
        // between_runs: no_baseline, documented by the checker
        state: context.previous as RedisState | null,
      },
    );
    return { raw: { family: 'data', kind: 'redis', result, subjects: REDIS_CODE_SUBJECTS }, state: result.state };
  },
  rabbitmq: async (check, context, recorder) => {
    const { config } = check;
    const result = await runRabbit(
      config,
      { auth: optionalSecret(context, config.auth), ca: optionalSecret(context, config.ca) },
      {
        signal: context.signal,
        clock: dataClock,
        dial: recorder.dial,
        timeoutMs: check.timeout_ms,
        tlsMinVersion: TLS_MIN_VERSION,
        policy: RABBIT_POLICY,
        limits: { ...RABBIT_LIMITS, maxStateGapMs: maxStateGapMs(check.interval_s, check.timeout_ms) },
        // timers of another target, older than maxStateGapMs or broken are discarded by the checker (timers_discarded)
        state: context.previous as RabbitState | null,
      },
    );
    return { raw: { family: 'data', kind: 'rabbitmq', result, subjects: RABBIT_CODE_SUBJECTS }, state: result.state };
  },
  kafka: async (check, context, recorder) => {
    const { config } = check;
    const result = await runKafka(config, {
      timeoutMs: check.timeout_ms,
      approve: recorder.approve,
      signal: context.signal,
      auth: secretOrNull(context, config.auth),
      ca: secretOrNull(context, config.ca),
      rules: KAFKA_RULES,
    });
    return { raw: { family: 'infra', kind: 'kafka', result }, state: result.state };
  },
  k8s: async (check, context, recorder) => {
    const { config } = check;
    const token = context.secret(config.token.secret);
    // the checker would call an empty token options_invalid: a secret the agent does not have is secret_missing
    if (token === undefined || token === '') return { raw: { family: 'agent', kind: 'k8s', code: 'secret_missing', params: { field: 'token' } }, state: null };
    const result = await runK8s(config, {
      timeoutMs: check.timeout_ms,
      approve: recorder.approve,
      signal: context.signal,
      token,
      ca: secretOrNull(context, config.ca),
      nowMs: context.nowMs,
      previous: context.previous,
      rules: K8S_RULES,
    });
    return { raw: { family: 'infra', kind: 'k8s', result }, state: result.state };
  },
  node: async (check, context, recorder) => {
    const { config } = check;
    const result = await runNode(config, {
      timeoutMs: check.timeout_ms,
      approve: recorder.approve,
      signal: context.signal,
      ca: secretOrNull(context, config.ca),
      nowMs: context.nowMs,
      previous: context.previous,
      rules: { ...NODE_RULES, maxSampleAgeMs: maxSampleAgeMs(check.interval_s, check.timeout_ms) },
    });
    return { raw: { family: 'infra', kind: 'node', result }, state: result.state };
  },
};

/** Runs the checker of the kind. Never throws: a fault of the agent is a result of its own (internal_error). */
export async function runCheck(context: RunContext): Promise<RunOutput> {
  const recorder = new DialRecorder(context.gate);
  const run = RUNS[context.check.kind] as Run<CheckKind>;
  try {
    const output = await run(context.check, context, recorder);
    return { ...output, dial: recorder.reason };
  } catch {
    return { raw: { family: 'agent', kind: context.check.kind, code: 'internal_error', params: {} }, state: null, dial: recorder.reason };
  }
}
