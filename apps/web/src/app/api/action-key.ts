import { useCallback, useRef } from 'react';
import { useApi } from '../services';
import { ApiError } from './errors';

/** May the next attempt of the same user action use a NEW key? Only when the first one is known to be over, not "maybe applied". */
export function keyIsSettled(error?: unknown): boolean {
  if (error === undefined) return true;
  // 408 comes from a gateway that gave up waiting: the request may have been processed. 5xx the same.
  if (error instanceof ApiError) return error.status < 500 && error.status !== 408 && error.code !== 'idempotency_in_progress' && !error.mayHaveBeenApplied;
  return false;
}

/**
 * One Idempotency-Key per user ACTION ("Resolve this incident"), not per request. Use `key()` for every attempt of the action
 * (the user pressing the button again after a timeout, a lost connection or an unreadable answer) and call `settle(error?)`
 * when an attempt ends: the key is renewed only after a success or a definite refusal, never while the outcome is unknown.
 *
 * Known limits (document them in the feature): the key belongs to the ACTION, not to the body. If the user EDITS the form after an
 * unknown outcome, the retry reuses the key with a different body; the server answers `idempotency_conflict` (a definite refusal,
 * so the next click gets a new key and sends the edited body). A dialog that is closed and reopened loses its key (the hook unmounts),
 * so the reopened form is a new action.
 */
export function useActionKey(): { key: () => string; settle: (error?: unknown) => void } {
  const api = useApi();
  const current = useRef<string | null>(null);
  const key = useCallback(() => {
    current.current ??= api.newIdempotencyKey();
    return current.current;
  }, [api]);
  const settle = useCallback((error?: unknown) => {
    if (keyIsSettled(error)) current.current = null;
  }, []);
  return { key, settle };
}
