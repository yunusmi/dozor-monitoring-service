// Outbox state machine (BUSINESS_LOGIC 6, DATA_MODEL outbox). Functions return the next state; the caller writes it.

export type OutboxStatus = 'pending' | 'sent' | 'failed' | 'expired';

export interface OutboxPolicy {
  /** Attempts after which a failing message becomes `failed` (spec: 5). */
  readonly maxAttempts: number;
  /** A message older than this is never sent (spec: 60 min). */
  readonly expiryMs: number;
  /** First backoff step (spec: 30 s). */
  readonly baseDelayMs: number;
  /** How far in the future a creation time may be before the row is treated as corrupt (assumption, not in the spec). */
  readonly clockSkewMs: number;
}

export const SPEC_OUTBOX_POLICY: OutboxPolicy = { maxAttempts: 5, expiryMs: 60 * 60_000, baseDelayMs: 30_000, clockSkewMs: 60_000 };

export interface OutboxMessage {
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly createdAtMs: number;
  /**
   * When the message is due. Expiry counts from here, not from creation, so a step planned for +5 min
   * does not age while it waits. Absent: due at creation.
   */
  readonly dueAtMs?: number;
  /** null: never failed yet, may be sent at once. */
  readonly nextRetryAtMs: number | null;
}

function assertPolicy(p: OutboxPolicy): void {
  if (!Number.isInteger(p.maxAttempts) || p.maxAttempts < 1) throw new RangeError('maxAttempts must be an integer >= 1');
  if (!(p.expiryMs > 0) || !Number.isFinite(p.expiryMs)) throw new RangeError('expiryMs must be positive');
  if (!(p.baseDelayMs > 0) || !Number.isFinite(p.baseDelayMs)) throw new RangeError('baseDelayMs must be positive');
  if (!(p.clockSkewMs >= 0) || !Number.isFinite(p.clockSkewMs)) throw new RangeError('clockSkewMs must be >= 0');
}

/** Delay after the n-th failed attempt (n >= 1): base * 2^(n-1). */
export function backoffMs(attempt: number, baseDelayMs: number): number {
  if (!Number.isInteger(attempt) || attempt < 1) throw new RangeError('attempt must be an integer >= 1');
  return baseDelayMs * 2 ** Math.min(attempt - 1, 40);
}

/** The moment the age of a message is counted from. */
function anchorOf(msg: OutboxMessage): number {
  return msg.dueAtMs !== undefined && msg.dueAtMs > msg.createdAtMs ? msg.dueAtMs : msg.createdAtMs;
}

/** "Older than the expiry": exactly the expiry age is still alive. Fails closed: a non-finite time counts as expired. */
export function isExpired(anchorAtMs: number, nowMs: number, policy: OutboxPolicy): boolean {
  if (!Number.isFinite(anchorAtMs) || !Number.isFinite(nowMs)) return true;
  return nowMs - anchorAtMs > policy.expiryMs;
}

export type SendDecision =
  | { readonly action: 'send' }
  | { readonly action: 'expire' }
  | { readonly action: 'wait'; readonly untilMs: number }
  | { readonly action: 'fail'; readonly reason: 'attempts_exhausted' | 'invalid_state' }
  | { readonly action: 'skip'; readonly reason: 'final' };

function validState(msg: OutboxMessage, nowMs: number, policy: OutboxPolicy): boolean {
  if (!Number.isFinite(nowMs) || !Number.isFinite(msg.createdAtMs)) return false;
  if (!Number.isInteger(msg.attempts) || msg.attempts < 0) return false;
  if (msg.dueAtMs !== undefined && !Number.isFinite(msg.dueAtMs)) return false;
  if (msg.nextRetryAtMs !== null && !Number.isFinite(msg.nextRetryAtMs)) return false;
  // a creation time from the future beyond the allowed skew: the row or the clock is wrong, do not send
  return msg.createdAtMs <= nowMs + policy.clockSkewMs;
}

/** What a worker does with a message it has just picked up. Anything doubtful is not sent. */
export function decideSend(msg: OutboxMessage, nowMs: number, policy: OutboxPolicy): SendDecision {
  assertPolicy(policy);
  if (msg.status !== 'pending') return { action: 'skip', reason: 'final' };
  if (!validState(msg, nowMs, policy)) return { action: 'fail', reason: 'invalid_state' };
  if (msg.attempts >= policy.maxAttempts) return { action: 'fail', reason: 'attempts_exhausted' };
  if (isExpired(anchorOf(msg), nowMs, policy)) return { action: 'expire' };
  let until = msg.dueAtMs ?? 0;
  if (msg.nextRetryAtMs !== null) {
    // if the clock went back the retry time may be far ahead: never wait longer than one backoff step
    const cap = nowMs + backoffMs(Math.max(1, msg.attempts), policy.baseDelayMs);
    until = Math.max(until, Math.min(msg.nextRetryAtMs, cap));
  }
  if (until > nowMs) return { action: 'wait', untilMs: until };
  return { action: 'send' };
}

export type AttemptOutcome =
  | { readonly kind: 'success' }
  /**
   * retryable false: the error will not go away by itself (for example the bot was removed from the chat).
   * retryAfterMs: the delay the remote side asked for (Telegram 429 retry_after); the longer of it and the backoff is used.
   */
  | { readonly kind: 'failure'; readonly retryable: boolean; readonly retryAfterMs?: number };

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
  if (!Number.isFinite(nowMs)) throw new RangeError('nowMs must be finite');
  if (msg.status !== 'pending') {
    return { status: msg.status, attempts: msg.attempts, nextRetryAtMs: msg.nextRetryAtMs, reason: 'already_final' };
  }
  const attempts = msg.attempts + 1;
  if (outcome.kind === 'success') return { status: 'sent', attempts, nextRetryAtMs: null, reason: 'sent' };
  if (!outcome.retryable) return { status: 'failed', attempts, nextRetryAtMs: null, reason: 'not_retryable' };
  if (attempts >= policy.maxAttempts) return { status: 'failed', attempts, nextRetryAtMs: null, reason: 'attempts_exhausted' };
  const asked = outcome.retryAfterMs !== undefined && Number.isFinite(outcome.retryAfterMs) && outcome.retryAfterMs > 0 ? outcome.retryAfterMs : 0;
  const retryAt = nowMs + Math.max(backoffMs(attempts, policy.baseDelayMs), asked);
  // A retry that would fall after the expiry can never be sent: expire now.
  if (retryAt - anchorOf(msg) > policy.expiryMs) {
    return { status: 'expired', attempts, nextRetryAtMs: null, reason: 'expired_before_retry' };
  }
  return { status: 'pending', attempts, nextRetryAtMs: retryAt, reason: 'retry' };
}
