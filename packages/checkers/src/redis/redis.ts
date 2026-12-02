import { createHash } from 'node:crypto';
import type { Socket } from 'node:net';
import { TLSSocket } from 'node:tls';
import { AbstractConnector, Redis } from 'ioredis';
import {
  approveTarget,
  bareHost,
  caSecretState,
  CheckFailure,
  DeadlineError,
  elapsedMs,
  GuardedStream,
  isTlsMinVersion,
  isValidTimeout,
  leakForms,
  notAVerdict,
  openTcp,
  parseRedis,
  secretState,
  secureContext,
  SHARED_CODE_SUBJECTS,
  SocketScope,
  startDeadline,
  startTls,
  versionNumber,
  type CheckResult,
  type CodeSubjects,
  type Deadline,
  type Params,
  type RedisCheckConfig,
  type RunOptions,
  type SharedErrorCode,
} from '../data-shared/index.ts';
import { RedisGuard, type ReplyKind } from './redis-guard.ts';

export type RedisErrorCode =
  | SharedErrorCode
  | 'auth_failed'
  | 'auth_required'
  | 'auth_not_configured'
  | 'acl_denied'
  | 'too_many_connections'
  | 'protected_mode'
  | 'unavailable'
  | 'command_failed'
  | 'response_too_large'
  | RedisViolation;

export type RedisViolation = 'hit_rate_low' | 'no_traffic' | 'memory_high' | 'memory_unlimited';

export const REDIS_CODE_SUBJECTS: CodeSubjects<RedisErrorCode> = {
  ...SHARED_CODE_SUBJECTS,
  auth_failed: 'target',
  auth_required: 'target',
  auth_not_configured: 'target',
  acl_denied: 'target',
  too_many_connections: 'target',
  protected_mode: 'target',
  unavailable: 'target',
  command_failed: 'target',
  response_too_large: 'target',
  hit_rate_low: 'target',
  memory_high: 'target',
  no_traffic: 'policy',
  memory_unlimited: 'policy',
};
export const REDIS_NOT_A_VERDICT: ReadonlySet<RedisErrorCode> = notAVerdict(REDIS_CODE_SUBJECTS);

export interface RedisSecrets {
  readonly password?: string | undefined;
  readonly ca?: string | undefined;
}

// Product decisions that are open (Q-47). None of them has a default.
export interface RedisPolicy {
  // min_hit_rate is set and there were no reads at all: is that a failure?
  readonly noTraffic: 'ok' | 'fail';
  // max_mem_pct is set and the server has no memory limit (maxmemory 0): is that a failure?
  readonly unlimitedMemory: 'ok' | 'fail';
  // since_start: the counters since the start of the server; between_runs: the difference to the previous run (needs `state`).
  readonly hitRateWindow: 'since_start' | 'between_runs';
}

// Counters of the previous run, for hitRateWindow 'between_runs'. The caller stores what a run returned; nothing is kept here.
export interface RedisState {
  // Digest of host, port and run id: counters of another server or of a restarted one are not comparable.
  readonly source: string;
  readonly hits: number;
  readonly misses: number;
}

export interface RedisRunOptions extends RunOptions {
  readonly policy: RedisPolicy;
  readonly state: RedisState | null;
}

// no_traffic: no reads in the window; no_baseline: between_runs without a comparable previous run, nothing is measured yet.
export type HitRateState = 'measured' | 'no_traffic' | 'no_baseline' | 'unknown';
export type MemoryState = 'limited' | 'unlimited' | 'unknown';

export interface RedisPayload {
  readonly redis_version: string | null;
  readonly tls: boolean;
  readonly tls_version: string | null;
  // Whether the certificate of the server was verified; false with reject_unauthorized: false, null without TLS.
  readonly tls_verified: boolean | null;
  // Percent with two decimals.
  readonly hit_rate_pct: number | null;
  readonly hit_rate_state: HitRateState;
  readonly used_memory: number | null;
  readonly maxmemory: number | null;
  readonly mem_pct: number | null;
  readonly memory_state: MemoryState;
  readonly connected_clients: number | null;
  readonly violations: readonly RedisViolation[];
}

export interface RedisResult extends CheckResult<RedisErrorCode, RedisPayload> {
  readonly state: RedisState | null;
}

export interface ParsedInfo {
  readonly redis_version: string | null;
  readonly run_id: string | null;
  readonly keyspace_hits: number | null;
  readonly keyspace_misses: number | null;
  readonly used_memory: number | null;
  readonly maxmemory: number | null;
  readonly connected_clients: number | null;
}

function counter(value: string | undefined): number | null {
  if (value === undefined || !/^\d{1,16}$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

const INFO_FIELDS: ReadonlySet<string> = new Set([
  'redis_version',
  'run_id',
  'keyspace_hits',
  'keyspace_misses',
  'used_memory',
  'maxmemory',
  'connected_clients',
]);

export function parseInfo(text: string, forms: readonly string[]): ParsedInfo {
  const fields = new Map<string, string>();
  for (const line of text.split('\r\n')) {
    const at = line.indexOf(':');
    const key = at > 0 && at <= 32 ? line.slice(0, at) : '';
    if (INFO_FIELDS.has(key) && !fields.has(key)) fields.set(key, line.slice(at + 1));
  }
  const runId = fields.get('run_id');
  return {
    redis_version: versionNumber(fields.get('redis_version'), forms),
    run_id: runId !== undefined && /^[0-9a-f]{40}$/.test(runId) ? runId : null,
    keyspace_hits: counter(fields.get('keyspace_hits')),
    keyspace_misses: counter(fields.get('keyspace_misses')),
    used_memory: counter(fields.get('used_memory')),
    maxmemory: counter(fields.get('maxmemory')),
    connected_clients: counter(fields.get('connected_clients')),
  };
}

export interface Evaluation {
  readonly hit_rate_pct: number | null;
  readonly hit_rate_state: HitRateState;
  readonly mem_pct: number | null;
  readonly memory_state: MemoryState;
  readonly violations: readonly RedisViolation[];
  // A threshold is set but the number it needs is missing or garbage: fail closed.
  readonly unreadable: boolean;
}

export interface Reads {
  readonly hits: number;
  readonly misses: number;
}

// part * 100 compared with percent * whole, exactly: 57 of 100 is 57 %, which floating point (0.57 * 100) does not say.
function comparePercent(part: number, whole: number, percent: number): -1 | 0 | 1 {
  const left = BigInt(part) * 100n;
  const right = BigInt(percent) * BigInt(whole);
  return left < right ? -1 : left > right ? 1 : 0;
}

function percentOf(part: number, whole: number): number {
  return Math.round((part / whole) * 10_000) / 100;
}

// `reads` is null when the counters are unreadable and 'no_baseline' when there is nothing to compare with.
export function evaluateRedis(
  reads: Reads | 'no_baseline' | null,
  memory: { readonly used: number | null; readonly max: number | null },
  config: { readonly min_hit_rate?: number | undefined; readonly max_mem_pct?: number | undefined },
  policy: RedisPolicy,
): Evaluation {
  let unreadable = false;
  const violations: RedisViolation[] = [];

  let hitRate: number | null = null;
  let hitState: HitRateState = 'unknown';
  if (reads === 'no_baseline') {
    hitState = 'no_baseline';
  } else if (reads !== null) {
    const total = reads.hits + reads.misses;
    hitState = total === 0 ? 'no_traffic' : 'measured';
    if (total > 0) hitRate = percentOf(reads.hits, total);
    if (config.min_hit_rate !== undefined) {
      // K1: "Hit rate ниже", so exactly at the threshold is fine
      if (total > 0 && comparePercent(reads.hits, total, config.min_hit_rate) < 0) violations.push('hit_rate_low');
      if (total === 0 && policy.noTraffic === 'fail') violations.push('no_traffic');
    }
  } else if (config.min_hit_rate !== undefined) {
    unreadable = true;
  }

  let memPct: number | null = null;
  let memState: MemoryState = 'unknown';
  if (memory.max === 0) {
    memState = 'unlimited';
    if (config.max_mem_pct !== undefined && policy.unlimitedMemory === 'fail') violations.push('memory_unlimited');
  } else if (memory.max !== null && memory.used !== null) {
    memState = 'limited';
    memPct = percentOf(memory.used, memory.max);
    // BUSINESS_LOGIC 3: "greater than or equal" is a failure
    if (config.max_mem_pct !== undefined && comparePercent(memory.used, memory.max, config.max_mem_pct) >= 0) violations.push('memory_high');
  } else if (config.max_mem_pct !== undefined) {
    unreadable = true;
  }
  return { hit_rate_pct: hitRate, hit_rate_state: hitState, mem_pct: memPct, memory_state: memState, violations, unreadable };
}

// The error line of the server only chooses a code: it can carry user names, keys or the rejected password.
export function classifyRedisError(line: string): RedisErrorCode {
  switch (line.split(' ', 1)[0] ?? '') {
    case 'NOPERM':
      return 'acl_denied';
    case 'WRONGPASS':
      return 'auth_failed';
    case 'NOAUTH':
      return 'auth_required';
    case 'DENIED':
      return 'protected_mode';
    case 'LOADING':
    case 'BUSY':
    case 'MASTERDOWN':
      return 'unavailable';
  }
  if (line.startsWith('ERR max number of clients')) return 'too_many_connections';
  // Redis 6+, Redis < 6: a password was sent to a server that has none
  if (line.startsWith('ERR AUTH <password> called without any password') || line.startsWith('ERR Client sent AUTH, but no password is set')) {
    return 'auth_not_configured';
  }
  if (line.startsWith('ERR invalid password')) return 'auth_failed';
  // Redis < 6 without AUTH
  if (line.startsWith('ERR operation not permitted')) return 'auth_required';
  return 'command_failed';
}

class RedisFailure extends Error {
  readonly code: RedisErrorCode;
  readonly params: Params;
  constructor(code: RedisErrorCode, params: Params = {}) {
    super(code);
    this.name = 'RedisFailure';
    this.code = code;
    this.params = params;
  }
}

// Gives ioredis the stream that is already open. disconnect() of the original ends the socket and destroys it two seconds later.
class OpenConnector extends AbstractConnector {
  readonly #opened: GuardedStream;
  constructor(opened: GuardedStream) {
    super(0);
    this.#opened = opened;
  }

  override connect(): Promise<Socket> {
    return Promise.resolve(this.#opened);
  }

  override disconnect(): void {
    this.#opened.destroy();
  }
}

interface Answer {
  readonly info: string;
  readonly tlsVersion: string | null;
}

async function ask(login: { readonly username: string | null; readonly password: string } | null, socket: Socket, scope: SocketScope, deadline: Deadline): Promise<Answer> {
  const guard = new RedisGuard();
  const stream = scope.add(new GuardedStream(socket, guard));
  // a server that refuses us (too many clients, protected mode) says so before any command and closes
  stream.start();
  let step: 'connect' | 'auth' | 'ping' | 'info' = 'connect';
  const client = new Redis({
    Connector: class extends OpenConnector {
      constructor() {
        super(stream);
      }
    },
    lazyConnect: true,
    // one attempt only: no reconnect loop, no retried commands
    retryStrategy: () => null,
    reconnectOnError: null,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    enableReadyCheck: false,
    autoResendUnfulfilledCommands: false,
    // the client announces itself with extra commands by default; only AUTH, PING and INFO go out
    disableClientInfo: true,
    protocol: 2,
    maintNotifications: 'disabled',
  });
  // the outcome is reported by the rejected command of this run
  client.on('error', () => undefined);
  const run = <T>(name: 'auth' | 'ping' | 'info', kind: ReplyKind, send: () => Promise<T>): Promise<T> => {
    step = name;
    guard.expect(kind);
    return deadline.race(send());
  };
  try {
    await deadline.race(client.connect());
    if (login !== null) {
      // AUTH user password (Redis 6 ACL) or AUTH password (the default user)
      const { username, password } = login;
      const reply = await run('auth', 'status', () => (username === null ? client.auth(password) : client.auth(username, password)));
      if (reply !== 'OK') throw new RedisFailure('bad_response');
    }
    if ((await run('ping', 'status', () => client.ping())) !== 'PONG') throw new RedisFailure('bad_response');
    const info = await run('info', 'bulk', () => client.info());
    return { info, tlsVersion: socket instanceof TLSSocket ? socket.getProtocol() : null };
  } catch (error) {
    if (error instanceof DeadlineError || error instanceof RedisFailure) throw error;
    // the error of the server explains more than the fact that the connection ended after it
    if (guard.errorLine === null) {
      if (stream.violation === null) throw new RedisFailure('connect_failed');
      throw new RedisFailure(stream.violation === 'response_too_large' ? 'response_too_large' : 'bad_response');
    }
    const code = classifyRedisError(guard.errorLine);
    throw new RedisFailure(code, code === 'acl_denied' ? { command: step } : {});
  } finally {
    client.disconnect();
  }
}

function sourceDigest(cfg: RedisCheckConfig, runId: string): string {
  return createHash('sha256').update(JSON.stringify([bareHost(cfg.host), cfg.port, runId])).digest('hex');
}

function readsInWindow(info: ParsedInfo, source: string | null, options: RedisRunOptions): Reads | 'no_baseline' | null {
  if (info.keyspace_hits === null || info.keyspace_misses === null) return null;
  const now = { hits: info.keyspace_hits, misses: info.keyspace_misses };
  if (options.policy.hitRateWindow === 'since_start') return now;
  // without the run id a restart would look like a huge window, so it is required
  if (source === null) return null;
  const before = options.state;
  if (before === null || typeof before !== 'object' || before.source !== source) return 'no_baseline';
  if (!Number.isSafeInteger(before.hits) || !Number.isSafeInteger(before.misses)) return 'no_baseline';
  // CONFIG RESETSTAT sets the counters back without a restart
  if (before.hits < 0 || before.misses < 0 || before.hits > now.hits || before.misses > now.misses) return 'no_baseline';
  return { hits: now.hits - before.hits, misses: now.misses - before.misses };
}

function validPolicy(policy: RedisPolicy): boolean {
  return (
    typeof policy === 'object' &&
    policy !== null &&
    (policy.noTraffic === 'ok' || policy.noTraffic === 'fail') &&
    (policy.unlimitedMemory === 'ok' || policy.unlimitedMemory === 'fail') &&
    (policy.hitRateWindow === 'since_start' || policy.hitRateWindow === 'between_runs')
  );
}

export async function runRedis(config: unknown, secrets: RedisSecrets, options: RedisRunOptions): Promise<RedisResult> {
  const started = options.clock.now();
  const done = (code: RedisErrorCode | null, params: Params, payload: RedisPayload | null, state: RedisState | null = options.state): RedisResult => ({
    ok: code === null,
    latency_ms: elapsedMs(options.clock, started),
    error: code === null ? null : { code, params },
    payload,
    state,
  });

  if (!isValidTimeout(options.timeoutMs)) return done('timeout_invalid', {}, null);
  if (!isTlsMinVersion(options.tlsMinVersion)) return done('options_invalid', { field: 'tlsMinVersion' }, null);
  if (!validPolicy(options.policy)) return done('options_invalid', { field: 'policy' }, null);
  const parsed = parseRedis(config);
  if (!parsed.ok) return done('config_invalid', { field: parsed.field, reason: parsed.reason }, null);
  const cfg = parsed.value;

  const deadline = startDeadline(options.timeoutMs, options.signal);
  const scope = new SocketScope();
  try {
    const secret = (field: 'password' | 'ca', value: string | undefined): string => {
      const state = secretState(value);
      if (state !== 'ok' || value === undefined) throw new RedisFailure(state === 'ok' ? 'secret_missing' : state, { field });
      return value;
    };
    const password = cfg.password === undefined ? null : secret('password', secrets.password);
    const caState = cfg.ca === undefined ? 'ok' : caSecretState(secrets.ca);
    if (caState !== 'ok') throw new RedisFailure(caState, { field: 'ca' });
    const ca = cfg.ca === undefined ? null : secret('ca', secrets.ca);

    const address = await approveTarget({ host: bareHost(cfg.host), port: cfg.port }, options.dial, deadline);
    const settings = { host: cfg.host, verify: cfg.reject_unauthorized, minVersion: options.tlsMinVersion, ca };
    const context = cfg.tls ? secureContext(settings) : null;
    if (cfg.tls && context === null) throw new RedisFailure('secret_invalid', { field: 'ca' });
    const tcp = await openTcp(scope, address, cfg.port, deadline);
    const socket = context === null ? tcp : await startTls(scope, tcp, context, settings, deadline);
    const answer = await ask(password === null ? null : { username: cfg.username ?? null, password }, socket, scope, deadline);

    const info = parseInfo(answer.info, leakForms([password ?? undefined]));
    const source = info.run_id === null ? null : sourceDigest(cfg, info.run_id);
    const evaluation = evaluateRedis(readsInWindow(info, source, options), { used: info.used_memory, max: info.maxmemory }, cfg, options.policy);
    const state =
      source === null || info.keyspace_hits === null || info.keyspace_misses === null
        ? options.state
        : { source, hits: info.keyspace_hits, misses: info.keyspace_misses };
    const payload: RedisPayload = {
      redis_version: info.redis_version,
      tls: cfg.tls,
      tls_version: answer.tlsVersion,
      tls_verified: cfg.tls ? cfg.reject_unauthorized : null,
      hit_rate_pct: evaluation.hit_rate_pct,
      hit_rate_state: evaluation.hit_rate_state,
      used_memory: info.used_memory,
      maxmemory: info.maxmemory,
      mem_pct: evaluation.mem_pct,
      memory_state: evaluation.memory_state,
      connected_clients: info.connected_clients,
      violations: evaluation.violations,
    };
    if (evaluation.unreadable) return done('bad_response', {}, payload, state);
    switch (evaluation.violations[0]) {
      case 'hit_rate_low':
        return done('hit_rate_low', { hit_rate_pct: evaluation.hit_rate_pct, min_hit_rate: cfg.min_hit_rate ?? null }, payload, state);
      case 'memory_high':
        return done('memory_high', { mem_pct: evaluation.mem_pct, max_mem_pct: cfg.max_mem_pct ?? null }, payload, state);
      case 'no_traffic':
        return done('no_traffic', {}, payload, state);
      case 'memory_unlimited':
        return done('memory_unlimited', {}, payload, state);
      default:
        return done(null, {}, payload, state);
    }
  } catch (error) {
    if (error instanceof DeadlineError) return done(error.why, {}, null);
    if (error instanceof CheckFailure || error instanceof RedisFailure) return done(error.code, error.params, null);
    return done('connect_failed', {}, null);
  } finally {
    deadline.dispose();
    scope.destroyAll();
  }
}
