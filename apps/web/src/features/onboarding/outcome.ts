import { isApiError, keyIsSettled } from '../../app/public';

/**
 * How a failed create ended, for the words shown: `maybe` the outcome is unknown (the same Idempotency-Key must be used again and the
 * form stays as it was), `conflict` the server says the name is taken, `forbidden` the role is too low, `failed` a definite refusal.
 * `idempotency_conflict` counts as `maybe`: the key was seen with another body, so something may exist already; never a silent new key.
 */
export type Outcome = 'maybe' | 'conflict' | 'forbidden' | 'failed';

export const isKeyConflict = (error: unknown): boolean => isApiError(error) && error.code === 'idempotency_conflict';

export function outcomeOf(error: unknown): Outcome {
  if (!keyIsSettled(error) || isKeyConflict(error)) return 'maybe';
  if (isApiError(error)) {
    if (error.status === 409 || error.code === 'conflict') return 'conflict';
    if (error.status === 403) return 'forbidden';
  }
  return 'failed';
}

/** True when the key of the action may be renewed: only after a definite answer. */
export const keyMayRenew = (error: unknown): boolean => outcomeOf(error) !== 'maybe';
