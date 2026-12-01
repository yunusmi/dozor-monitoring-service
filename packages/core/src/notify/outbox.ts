// Outbox state machine (BUSINESS_LOGIC 6, DATA_MODEL outbox). Functions return the next state; the caller writes it.

export type OutboxStatus = 'pending' | 'sent' | 'failed' | 'expired';

export interface OutboxPolicy {
  /** Attempts after which a failing message becomes `failed` (spec: 5). */
  readonly maxAttempts: number;
  /** A message older than this is never sent (spec: 60 min). */
  readonly expiryMs: number;
  /** First backoff step (spec: 30 s). */
  readonly baseDelayMs: number;
}

export const SPEC_OUTBOX_POLICY: OutboxPolicy = { maxAttempts: 5, expiryMs: 60 * 60_000, baseDelayMs: 30_000 };

export interface OutboxMessage {
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly createdAtMs: number;
  /** null: never failed yet, may be sent at once. */
  readonly nextRetryAtMs: number | null;
}

function assertPolicy(p: OutboxPolicy): void {
  if (!Number.isInteger(p.maxAttempts) || p.maxAttempts < 1) throw new RangeError('maxAttempts must be an integer >= 1');
  if (!(p.expiryMs > 0) || !Number.isFinite(p.expiryMs)) throw new RangeError('expiryMs must be positive');
  if (!(p.baseDelayMs > 0) || !Number.isFinite(p.baseDelayMs)) throw new RangeError('baseDelayMs must be positive');
}

/** Delay after the n-th failed attempt (n >= 1): base * 2^(n-1). */
export function backoffMs(attempt: number, baseDelayMs: number): number {
  if (!Number.isInteger(attempt) || attempt < 1) throw new RangeError('attempt must be an integer >= 1');
  return baseDelayMs * 2 ** Math.min(attempt - 1, 40);
}

/** "Older than the expiry": exactly the expiry age is still alive. */
export function isExpired(createdAtMs: number, nowMs: number, policy: OutboxPolicy): boolean {
  return nowMs - createdAtMs > policy.expiryMs;
}

export type SendDecision =
  | { readonly action: 'send' }
  | { readonly action: 'expire' }
  | { readonly action: 'wait'; readonly untilMs: number }
  | { readonly action: 'skip'; readonly reason: 'final' };

/** What a worker does with a message it has just picked up. */
export function decideSend(msg: OutboxMessage, nowMs: number, policy: OutboxPolicy): SendDecision {
  assertPolicy(policy);
  if (msg.status !== 'pending') return { action: 'skip', reason: 'final' };
  if (isExpired(msg.createdAtMs, nowMs, policy)) return { action: 'expire' };
  if (msg.nextRetryAtMs !== null && msg.nextRetryAtMs > nowMs) return { action: 'wait', untilMs: msg.nextRetryAtMs };
  return { action: 'send' };
}

export type AttemptOutcome =
  | { readonly kind: 'success' }
  /** retryable false: the error will not go away by itself (for example the bot was removed from the chat). */
  | { readonly kind: 'failure'; readonly retryable: boolean };

export type TransitionReason = 'sent' | 'retry' | 'attempts_exhausted' | 'not_retryable' | 'expired_before_retry' | 'already_final';

export interface OutboxTransition {
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly nextRetryAtMs: number | null;
  readonly reason: TransitionReason;
}

/** The state after one send attempt made at nowMs. */
export function applyAttempt(msg: OutboxMessage, outcome: AttemptOutcome, nowMs: number, policy: OutboxPolicy): OutboxTransition {
  assertPolicy(policy);
  if (msg.status !== 'pending') {
    return { status: msg.status, attempts: msg.attempts, nextRetryAtMs: msg.nextRetryAtMs, reason: 'already_final' };
  }
  const attempts = msg.attempts + 1;
  if (outcome.kind === 'success') return { status: 'sent', attempts, nextRetryAtMs: null, reason: 'sent' };
  if (!outcome.retryable) return { status: 'failed', attempts, nextRetryAtMs: null, reason: 'not_retryable' };
  if (attempts >= policy.maxAttempts) return { status: 'failed', attempts, nextRetryAtMs: null, reason: 'attempts_exhausted' };
  const retryAt = nowMs + backoffMs(attempts, policy.baseDelayMs);
  // A retry that would fall after the expiry can never be sent: expire now.
  if (retryAt - msg.createdAtMs > policy.expiryMs) {
    return { status: 'expired', attempts, nextRetryAtMs: null, reason: 'expired_before_retry' };
  }
  return { status: 'pending', attempts, nextRetryAtMs: retryAt, reason: 'retry' };
}
