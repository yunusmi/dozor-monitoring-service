import type { Issue, Params } from '@dozor/core/checks';
import { AbortedError, type Deadline } from './clock.ts';
import type { Cancelled, Failure, Phases, Refusal, RefusalReason } from './types.ts';

// Carries no address: the answer must not map the inner network.
export class RefusedError extends Error {
  override readonly name = 'RefusedError';
  readonly reason: RefusalReason;
  readonly params: Params;
  // set by the HTTP checker when a redirect is the reason
  hop = 0;
  constructor(reason: RefusalReason, params: Params = {}) {
    super(reason);
    this.reason = reason;
    this.params = params;
  }
}

export class NetworkError extends Error {
  override readonly name = 'NetworkError';
  readonly code: string | null;
  constructor(code: string | null) {
    super(code ?? 'unknown');
    this.code = code;
  }
}

// Only the machine code of an error leaves the checker: messages may quote addresses, headers and response bytes.
export function networkCode(error: Error): string | null {
  const code: unknown = 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : null;
}

const PROGRAMMING_CODES: ReadonlySet<string> = new Set([
  'ERR_INVALID_CHAR', 'ERR_UNESCAPED_CHARACTERS', 'ERR_INVALID_HTTP_TOKEN', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_VALUE', 'ERR_OUT_OF_RANGE',
]);

export type Problem =
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'refused'; readonly error: RefusedError }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'network_error'; readonly code: string | null };

// Rethrows mistakes of the program; everything the network can cause becomes a result.
export function problemOf(error: unknown, deadline: Deadline): Problem {
  const state = deadline.state;
  if (state === 'cancelled') return { kind: 'cancelled' };
  if (error instanceof RefusedError) return { kind: 'refused', error };
  if (state === 'timeout') return { kind: 'timeout' };
  if (!(error instanceof Error) || error instanceof AbortedError) throw error;
  const code = error instanceof NetworkError ? error.code : networkCode(error);
  const programming = error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError;
  if (code === null ? programming : PROGRAMMING_CODES.has(code)) throw error;
  // c-ares gave up a little before the deadline: the same event for the user
  if (code === 'ETIMEOUT') return { kind: 'timeout' };
  return { kind: 'network_error', code };
}

// The first problem of a configuration as a refusal.
export function configRefusal(issues: readonly Issue[]): RefusedError {
  return new RefusedError('config_invalid', { issue: issues[0]?.key ?? null });
}

export function refusal(error: RefusedError): Refusal {
  return {
    kind: 'refused',
    ok: false,
    reason: error.reason,
    hop: error.hop,
    error: { key: `checks.net.${error.reason}`, text: null, params: { ...error.params, hop: error.hop } },
  };
}

export type FailureProblem = Extract<Problem, { kind: 'timeout' | 'network_error' }>;

// Failures that say something about the probe, not about the monitored target: the machine ran out of something, has no
// route of that family, or the checker caught something wrong with itself. Every other code, an unknown one and a timeout
// included, is a failure of the target: a doubt never hides an outage (a proxy that answers 5xx with a big page, another
// service on the port, a name that does not resolve are all failures of the target).
export const PROBE_FAULT_CODES: ReadonlySet<string> = new Set([
  // resources of this machine
  'EMFILE', 'ENFILE', 'ENOBUFS', 'ENOMEM', 'EADDRINUSE', 'EADDRNOTAVAIL',
  // this machine may not or cannot send at all
  'EACCES', 'EPERM', 'ENETDOWN', 'EAFNOSUPPORT',
  // the local resolver library, not the DNS of the target
  'ENOTINITIALIZED', 'EDESTRUCTION', 'ECANCELLED', 'ELOADIPHLPAPI', 'EADDRGETNETWORKPARAMS', 'EBADFLAGS', 'EBADFAMILY', 'EBADHINTS', 'EBADQUERY', 'EBADSTR', 'EFILE',
  // the checker noticed a fault of its own; ERR_HANDLER (something odd thrown inside a handler of the exchange) is not
  // among them: no server can cause it today, and if one ever could, the outage must not be hidden
  'ERR_UNEXPECTED_PEER', 'ERR_SECOND_RESOLUTION',
]);

export const judgesTarget = (code: string | null): boolean => code === null || !PROBE_FAULT_CODES.has(code);

export function failure(problem: FailureProblem, timeoutMs: number, latencyMs: number, phases: Phases): Failure {
  const code = problem.kind === 'timeout' ? null : problem.code;
  return {
    kind: 'failed',
    ok: false,
    cause: problem.kind,
    code,
    judgesTarget: judgesTarget(code),
    error:
      problem.kind === 'timeout'
        ? { key: 'checks.net.timeout', text: `timeout ${timeoutMs} ms`, params: { timeoutMs } }
        : { key: 'checks.net.error', text: code, params: { code } },
    latencyMs,
    phases,
  };
}

// The common end of every checker except HTTP, which adds its conditions.
export function outcomeOf(error: unknown, deadline: Deadline, timeoutMs: number, phases: Phases): Cancelled | Refusal | Failure {
  const problem = problemOf(error, deadline);
  if (problem.kind === 'cancelled') return { kind: 'cancelled' };
  if (problem.kind === 'refused') return refusal(problem.error);
  return failure(problem, timeoutMs, Math.round(deadline.elapsedMs), phases);
}
