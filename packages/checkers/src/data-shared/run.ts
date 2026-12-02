// What every data checker (postgres, redis, rabbitmq) shares: result shape, options, the one total deadline.
import { isIP } from 'node:net';

export type ParamValue = string | number | boolean | null;
export type Params = Readonly<Record<string, ParamValue>>;

export interface CheckError<Code extends string> {
  readonly code: Code;
  readonly params: Params;
}

export interface CheckResult<Code extends string, Payload> {
  readonly ok: boolean;
  readonly latency_ms: number;
  readonly error: CheckError<Code> | null;
  readonly payload: Payload | null;
}

export interface CheckClock {
  // Epoch milliseconds. Injected so tests and the scheduler control time.
  now(): number;
}

export interface DialTarget {
  readonly host: string;
  readonly port: number;
}

// The network policy. It decides whether the agent may reach the target and returns the IP address to connect to
// (the checker connects to exactly this address, so a DNS answer cannot change between the check and the connection).
export type DialDecision = { readonly ok: true; readonly address: string } | { readonly ok: false };
export type Dial = (target: DialTarget, signal: AbortSignal) => Promise<DialDecision>;

export type TlsMinVersion = 'TLSv1.2' | 'TLSv1.3';

export interface RunOptions {
  readonly signal?: AbortSignal;
  readonly clock: CheckClock;
  readonly dial: Dial;
  // The one total timeout of the run (checks.timeout_ms): dial, connect, TLS, requests and closing. No default.
  readonly timeoutMs: number;
  // Lowest TLS version accepted from the server. No default: the documents do not name one.
  readonly tlsMinVersion: TlsMinVersion;
}

// Failures every checker can report before it speaks the protocol of its server.
export type SharedErrorCode =
  | 'config_invalid'
  | 'options_invalid'
  | 'timeout_invalid'
  | 'secret_missing'
  | 'secret_invalid'
  | 'network_denied'
  | 'address_invalid'
  | 'dial_failed'
  | 'dial_timeout'
  | 'timeout'
  | 'aborted'
  | 'connect_refused'
  | 'connect_failed'
  | 'tls_failed'
  | 'tls_verify_failed'
  | 'bad_response';

export const MAX_TIMEOUT_MS = 600_000;

// Whole milliseconds only: a fraction would reach timers and statement_timeout as something else than the caller meant.
export function isValidTimeout(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_TIMEOUT_MS;
}

export function isTlsMinVersion(value: unknown): value is TlsMinVersion {
  return value === 'TLSv1.2' || value === 'TLSv1.3';
}

// Ends a run with a code instead of a driver error: the text of a driver or of a server never travels further. Every checker has its
// own failure class for the codes only it knows.
export class CheckFailure extends Error {
  readonly code: SharedErrorCode;
  readonly params: Params;
  constructor(code: SharedErrorCode, params: Params = {}) {
    super(code);
    this.name = 'CheckFailure';
    this.code = code;
    this.params = params;
  }
}

export class DeadlineError extends Error {
  readonly why: 'timeout' | 'aborted';
  constructor(why: 'timeout' | 'aborted') {
    super(why);
    this.name = 'DeadlineError';
    this.why = why;
  }
}

export interface Deadline {
  readonly signal: AbortSignal;
  // Why the deadline passed, null while it did not.
  reason(): 'timeout' | 'aborted' | null;
  // Waits for the work or for the deadline, whichever is first. The work is not trusted to notice the signal itself;
  // what it does later (also a rejection) is ignored.
  race<T>(work: Promise<T>): Promise<T>;
  dispose(): void;
}

export function startDeadline(timeoutMs: number, external: AbortSignal | undefined): Deadline {
  const controller = new AbortController();
  let reason: 'timeout' | 'aborted' | null = null;
  const fire = (why: 'timeout' | 'aborted'): void => {
    if (reason !== null) return;
    reason = why;
    controller.abort();
  };
  const timer = setTimeout(() => fire('timeout'), timeoutMs);
  const onExternal = (): void => fire('aborted');
  if (external?.aborted === true) fire('aborted');
  else external?.addEventListener('abort', onExternal, { once: true });
  return {
    signal: controller.signal,
    reason: () => reason,
    race: <T>(work: Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const stop = (): void => reject(new DeadlineError(reason ?? 'aborted'));
        if (reason !== null) {
          work.then(
            () => undefined,
            () => undefined,
          );
          stop();
          return;
        }
        controller.signal.addEventListener('abort', stop, { once: true });
        work.then(
          (value) => {
            controller.signal.removeEventListener('abort', stop);
            resolve(value);
          },
          (error: unknown) => {
            controller.signal.removeEventListener('abort', stop);
            reject(error instanceof Error ? error : new Error('unknown failure'));
          },
        );
      }),
    dispose: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onExternal);
    },
  };
}

export function elapsedMs(clock: CheckClock, started: number): number {
  const delta = clock.now() - started;
  // the contract bounds latency_ms by ten minutes
  return Number.isFinite(delta) && delta > 0 ? Math.min(Math.round(delta), MAX_TIMEOUT_MS) : 0;
}

// Asks the network policy. A policy that hangs, throws, or returns something that is not an IP address never gets a connection.
export async function approveTarget(target: DialTarget, dial: Dial, deadline: Deadline): Promise<string> {
  let decision: DialDecision;
  try {
    // the call itself may throw synchronously
    decision = await deadline.race(Promise.resolve().then(() => dial(target, deadline.signal)));
  } catch (error) {
    if (error instanceof DeadlineError) {
      // the deadline passed while the policy (and its name resolution) was at work: the target was not even asked
      if (error.why === 'timeout') throw new CheckFailure('dial_timeout');
      throw error;
    }
    throw new CheckFailure('dial_failed');
  }
  if (decision.ok !== true) throw new CheckFailure('network_denied');
  if (typeof decision.address !== 'string' || isIP(decision.address) === 0) throw new CheckFailure('address_invalid');
  return decision.address;
}
