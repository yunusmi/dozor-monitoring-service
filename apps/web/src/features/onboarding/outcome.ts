import { isApiError, keyIsSettled } from '../../app/public';

/**
 * How a failed create ended, for the words shown: `maybe` the outcome is unknown (the same Idempotency-Key must be used again),
 * `conflict` the server says the name is taken, `forbidden` the role is too low, `failed` a definite refusal or an unreadable answer.
 */
export type Outcome = 'maybe' | 'conflict' | 'forbidden' | 'failed';

export function outcomeOf(error: unknown): Outcome {
  if (!keyIsSettled(error)) return 'maybe';
  if (isApiError(error)) {
    if (error.status === 409 || error.code === 'conflict') return 'conflict';
    if (error.status === 403) return 'forbidden';
  }
  return 'failed';
}
