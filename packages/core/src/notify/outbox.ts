// Outbox state machine (BUSINESS_LOGIC 6, DATA_MODEL outbox). Functions return the next state; the caller writes it.
// Rows and clocks may be wrong here: nothing throws, a doubtful row is delivered and the doubt is reported in `problems`.
import { isValidInstant } from './tz.ts';

export type OutboxStatus = 'pending' | 'sent' | 'failed' | 'expired';

export interface OutboxPolicy {
  /** Attempts after which a failing message becomes `failed` (spec: 5). */
  readonly maxAttempts: number;
  /** A message older than this is never sent (spec: 60 min). */
  readonly expiryMs: number;
  /** First backoff step (spec: 30 s). */
  readonly baseDelayMs: number;
  /** Difference between the clocks of the API and the workers that is normal and not reported. Not in the spec: a parameter. */
  readonly clockSkewMs: number;
  /** Longest legitimate wait before the first attempt (dueAtMs - createdAtMs). Not in the spec: a parameter. */
  readonly maxWaitMs: number;
}

/** Only the numbers the spec gives; the caller supplies clockSkewMs and maxWaitMs. */
export const SPEC_OUTBOX_POLICY: Pick<OutboxPolicy, 'maxAttempts' | 'expiryMs' | 'baseDelayMs'> = {
  maxAttempts: 5,
  expiryMs: 60 * 60_000,
  baseDelayMs: 30_000,
};

export interface OutboxMessage {
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly createdAtMs: number;
  /**
   * When the message is due. Expiry counts from here, not from creation, so a step planned for +5 min
   * does not age while it waits. Absent or null: due at creation.
   */
  readonly dueAtMs?: number | null;
  /** When to look at the row again: null in a new row, afterwards what `store` of a wait or applyAttempt says. */
  readonly nextRetryAtMs: number | null;
  /** Start of the retry wait: when the last attempt ended, by the clock of the worker. null before the first attempt. */
  readonly lastAttemptAtMs: number | null;
  /** Length of the retry wait (the backoff or the longer retry-after of the remote side). null before the first failure. */
  readonly retryDelayMs: number | null;
}

export type OutboxProblem =
  | 'outbox.invalid_policy'
  | 'outbox.invalid_now'
  | 'outbox.unknown_status'
  | 'outbox.invalid_created_at'
  | 'outbox.invalid_due_at'
  | 'outbox.due_too_far'
  | 'outbox.invalid_attempts'
  | 'outbox.invalid_next_retry'
  | 'outbox.invalid_last_attempt'
  | 'outbox.invalid_retry_delay'
  | 'outbox.created_in_future'
  | 'outbox.clock_jumped'
  | 'outbox.invalid_outcome'
  | 'outbox.invalid_retry_after';

const positive = (v: unknown): v is number => isValidInstant(v) && v > 0;
const notNegative = (v: unknown): v is number => isValidInstant(v) && v >= 0;

const POLICY_RULES: { readonly [K in keyof OutboxPolicy]: (v: unknown) => v is number } = {
  maxAttempts: (v): v is number => Number.isSafeInteger(v) && positive(v),
  expiryMs: positive,
  baseDelayMs: positive,
  clockSkewMs: notNegative,
  maxWaitMs: positive,
};

/** Strict check at startup or before saving: the invalid fields. Delivery itself never throws because of a bad policy. */
export function validateOutboxPolicy(policy: OutboxPolicy): Array<keyof OutboxPolicy> {
  const keys: Array<keyof OutboxPolicy> = ['maxAttempts', 'expiryMs', 'baseDelayMs', 'clockSkewMs', 'maxWaitMs'];
  return keys.filter((k) => !POLICY_RULES[k](policy[k]));
}

/** Invalid fields are replaced: by the spec numbers, no skew, and the expiry as the longest wait. */
function effectivePolicy(policy: Partial<OutboxPolicy> | null | undefined, problems: Set<OutboxProblem>): OutboxPolicy {
  const pick = (k: keyof OutboxPolicy, fallback: number): number => {
    const v: unknown = policy?.[k];
    if (POLICY_RULES[k](v)) return v;
    problems.add('outbox.invalid_policy');
    return fallback;
  };
  const expiryMs = pick('expiryMs', SPEC_OUTBOX_POLICY.expiryMs);
  return {
    maxAttempts: pick('maxAttempts', SPEC_OUTBOX_POLICY.maxAttempts),
    expiryMs,
    baseDelayMs: pick('baseDelayMs', SPEC_OUTBOX_POLICY.baseDelayMs),
    clockSkewMs: pick('clockSkewMs', 0),
    maxWaitMs: pick('maxWaitMs', expiryMs),
  };
}

/** Delay after the n-th failed attempt (n >= 1): base * 2^(n-1). */
export function backoffMs(attempt: number, baseDelayMs: number): number {
  if (!Number.isInteger(attempt) || attempt < 1) throw new RangeError('attempt must be an integer >= 1');
  return baseDelayMs * 2 ** Math.min(attempt - 1, 40);
}

/** "Older than the expiry": exactly the expiry age is still alive. A time that is not a number counts as expired. */
export function isExpired(anchorAtMs: number, nowMs: number, policy: Pick<OutboxPolicy, 'expiryMs'>): boolean {
  return !(nowMs - anchorAtMs <= policy.expiryMs);
}

interface RowTimes {
  readonly attempts: number;
  readonly created: number | null;
  /** The moment the age is counted from; null: no usable time in the row. */
  readonly anchor: number | null;
  /** Start and length of the current wait. start null: unknown. */
  readonly start: number | null;
  readonly delay: number;
  /** nextRetryAtMs when it is usable. */
  readonly stored: number | null;
}

function readRow(msg: OutboxMessage, p: OutboxPolicy, problems: Set<OutboxProblem>): RowTimes {
  const instant = (v: unknown, code: OutboxProblem): number | null => {
    if (v === null || v === undefined) return null;
    if (isValidInstant(v)) return v;
    problems.add(code);
    return null;
  };
  let attempts = msg.attempts;
  if (!Number.isSafeInteger(attempts) || attempts < 0) {
    problems.add('outbox.invalid_attempts');
    attempts = 0; // the next transition writes a correct counter
  }
  const last = instant(msg.lastAttemptAtMs, 'outbox.invalid_last_attempt');
  const stored = instant(msg.nextRetryAtMs, 'outbox.invalid_next_retry');
  const due = instant(msg.dueAtMs, 'outbox.invalid_due_at');

  let created = isValidInstant(msg.createdAtMs) ? msg.createdAtMs : null;
  if (created === null) {
    problems.add('outbox.invalid_created_at');
    if (due !== null) created = due - p.maxWaitMs; // the due time alone: at most one longest wait
  }
  let firstDelay = created !== null && due !== null && due > created ? due - created : 0;
  if (firstDelay > p.maxWaitMs) {
    problems.add('outbox.due_too_far');
    firstDelay = p.maxWaitMs;
  }
  const anchor = created !== null ? created + firstDelay : last;
  if (attempts === 0) return { attempts, created, anchor, start: created, delay: firstDelay, stored };

  let delay: number | null = null;
  if (notNegative(msg.retryDelayMs) && msg.retryDelayMs <= p.expiryMs) delay = msg.retryDelayMs;
  else problems.add('outbox.invalid_retry_delay');
  if (last === null) {
    problems.add('outbox.invalid_last_attempt');
    // nothing at all is known about the wait: no wait
    if (stored === null && delay === null) return { attempts, created, anchor, start: null, delay: 0, stored };
  }
  const length = delay ?? Math.min(backoffMs(attempts, p.baseDelayMs), p.expiryMs);
  return { attempts, created, anchor, start: last ?? (stored === null ? null : stored - length), delay: length, stored };
}

interface Reported {
  /** Doubts about the row, the policy or the clock: to be logged and shown to the operator. */
  readonly problems: readonly OutboxProblem[];
}

export type SendDecision = Reported &
  (
    | { readonly action: 'send' }
    | { readonly action: 'expire' }
    /**
     * Not yet. `untilMs` is the time, by the clock that gave nowMs, at which the row is to be decided again (decided, not sent);
     * it is never further away than the delay of the row plus the skew. When `store` is not null the caller MUST write it to
     * the row: a wait restarted after the clock went back is remembered only there, without the write it would restart on
     * every look and never end.
     */
    | { readonly action: 'wait'; readonly untilMs: number; readonly store: { readonly nextRetryAtMs: number } | null }
    | { readonly action: 'fail'; readonly reason: 'attempts_exhausted' }
    /** Nothing is written. unknown_status and invalid_clock (nowMs is not a time) need an operator, the row stays as it is. */
    | { readonly action: 'skip'; readonly reason: 'final' | 'unknown_status' | 'invalid_clock' }
  );

const FINAL: readonly string[] = ['sent', 'failed', 'expired'];

/**
 * What a worker does with a message it has just picked up.
 * A wait is (start, length): (lastAttemptAtMs, retryDelayMs), before the first attempt (createdAtMs, dueAtMs - createdAtMs).
 * A start in the future, or an attempt before the creation, means that the clock jumped in between: the wait restarts once
 * from now with its full length (so the retry-after of Telegram is kept) and the new end is stored in nextRetryAtMs.
 * A creation time in the future never blocks a message: its age is below the expiry and the attempts bound the rest.
 */
export function decideSend(msg: OutboxMessage, nowMs: number, policy: OutboxPolicy): SendDecision {
  const found = new Set<OutboxProblem>();
  const p = effectivePolicy(policy, found);
  if (FINAL.includes(msg.status)) return { action: 'skip', reason: 'final', problems: [...found] };
  if (msg.status !== 'pending') return { action: 'skip', reason: 'unknown_status', problems: [...found, 'outbox.unknown_status'] };
  if (!isValidInstant(nowMs)) return { action: 'skip', reason: 'invalid_clock', problems: [...found, 'outbox.invalid_now'] };

  const row = readRow(msg, p, found);
  const { created, start, delay, stored } = row;
  const end = start === null ? null : start + delay;
  if (isValidInstant(msg.createdAtMs) && msg.createdAtMs - nowMs > p.clockSkewMs) found.add('outbox.created_in_future');
  if (row.attempts >= p.maxAttempts) return { action: 'fail', reason: 'attempts_exhausted', problems: [...found] };
  // an end stored below the computed one is a restart after the clock went back; the time it cost is not held against the message
  const restartCost = end !== null && stored !== null && stored < end - p.clockSkewMs ? delay : 0;
  if (row.anchor !== null && isExpired(row.anchor + restartCost, nowMs, p)) return { action: 'expire', problems: [...found] };
  if (delay === 0) return { action: 'send', problems: [...found] };

  let until: number;
  const wentBack = start !== null && nowMs < start - p.clockSkewMs;
  const attemptBeforeCreation = start !== null && created !== null && start < created - p.clockSkewMs && nowMs >= created - p.clockSkewMs;
  if (end !== null && !wentBack && !attemptBeforeCreation) {
    until = end;
  } else {
    if (end !== null) found.add('outbox.clock_jumped');
    // any other end than the computed one, within one delay from now, can only come from a restart
    const restarted = stored !== null && stored !== end && stored - nowMs <= delay + p.clockSkewMs;
    until = restarted ? stored : nowMs + delay;
  }
  if (until <= nowMs) return { action: 'send', problems: [...found] };
  return { action: 'wait', untilMs: until, store: until === stored ? null : { nextRetryAtMs: until }, problems: [...found] };
}

export type AttemptOutcome =
  | { readonly kind: 'success' }
  /**
   * retryable false: the error will not go away by itself without somebody acting on the far side (for example a person who blocked
   * the bot in their private chat, or a 4xx that names a malformed request).
   * A chat of a COMPANY that refuses (the bot removed or without rights, the chat or topic gone) is NOT such an error: X8 lets those
   * alerts wait in the queue until an admin fixes the chat or the expiry ends them, so the Telegram sender reports it as retryable with
   * retryAfterMs (worker notifier/telegram sender.ts CHAT_REFUSED_RETRY_MS; DECISIONS T-053/T-301).
   * retryAfterMs: the delay the remote side asked for (Telegram 429 retry_after), or the pause of such a wait; the longer of it and the
   * backoff is used.
   */
  | { readonly kind: 'failure'; readonly retryable: boolean; readonly retryAfterMs?: number };

export type TransitionReason = 'sent' | 'retry' | 'attempts_exhausted' | 'not_retryable' | 'expired_before_retry' | 'already_final';

/** The fields of the row after the attempt; all of them are written. */
export interface OutboxTransition extends Reported {
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly nextRetryAtMs: number | null;
  readonly lastAttemptAtMs: number | null;
  readonly retryDelayMs: number | null;
  readonly reason: TransitionReason;
}

/**
 * The state after one send attempt that ended at nowMs. Never throws: the message is already out, its result must be recorded.
 * An outcome that cannot be read counts as a retryable failure (bounded by the attempts).
 */
export function applyAttempt(msg: OutboxMessage, outcome: AttemptOutcome, nowMs: number, policy: OutboxPolicy): OutboxTransition {
  const found = new Set<OutboxProblem>();
  const p = effectivePolicy(policy, found);
  if (FINAL.includes(msg.status)) {
    const { status, attempts, nextRetryAtMs, lastAttemptAtMs, retryDelayMs } = msg;
    return { status, attempts, nextRetryAtMs, lastAttemptAtMs, retryDelayMs, reason: 'already_final', problems: [...found] };
  }
  if (msg.status !== 'pending') found.add('outbox.unknown_status');
  const now = isValidInstant(nowMs) ? nowMs : null;
  if (now === null) found.add('outbox.invalid_now');
  const row = readRow(msg, p, found);
  const attempts = row.attempts + 1;
  const result = (status: OutboxStatus, reason: TransitionReason, nextRetryAtMs: number | null = null, retryDelayMs: number | null = null): OutboxTransition => ({
    status, attempts, nextRetryAtMs, lastAttemptAtMs: now, retryDelayMs, reason, problems: [...found],
  });

  const seen: { readonly kind?: unknown; readonly retryable?: unknown; readonly retryAfterMs?: unknown } | null | undefined = outcome;
  if (seen?.kind === 'success') return result('sent', 'sent');
  if (seen?.kind !== 'failure' || typeof seen.retryable !== 'boolean') found.add('outbox.invalid_outcome');
  else if (!seen.retryable) return result('failed', 'not_retryable');
  if (attempts >= p.maxAttempts) return result('failed', 'attempts_exhausted');

  let asked = 0;
  if (notNegative(seen?.retryAfterMs)) asked = Math.ceil(seen.retryAfterMs);
  else if (seen?.retryAfterMs !== undefined && seen.retryAfterMs !== null) found.add('outbox.invalid_retry_after');
  const delay = Math.max(backoffMs(attempts, p.baseDelayMs), asked);
  // A retry that would fall after the expiry can never be sent: expire now. An anchor in the future counts as now.
  const age = now === null || row.anchor === null ? 0 : Math.max(0, now - row.anchor);
  if (age + delay > p.expiryMs) return result('expired', 'expired_before_retry');
  return result('pending', 'retry', now === null ? null : now + delay, delay);
}
