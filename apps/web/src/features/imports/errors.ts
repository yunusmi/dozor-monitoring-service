import { isApiError } from '../../app/public';
import { retryAfterSeconds } from './model';
import type { MessageKey } from './messages';

export interface Failure {
  readonly key: MessageKey;
  /** Seconds of a Retry-After, for `errRate`. */
  readonly seconds?: number;
}

/** The call may have reached the server although no answer came (an unreadable 2xx, a 5xx, a time-out, a lost connection). */
export function mayHaveBeenApplied(error: unknown): boolean {
  if (isApiError(error)) return error.mayHaveBeenApplied || error.status >= 500 || error.status === 408 || error.code === 'invalid_response';
  if (typeof error !== 'object' || error === null) return false;
  return ('mayHaveBeenApplied' in error && error.mayHaveBeenApplied === true) || ('name' in error && error.name === 'TimeoutError');
}

/**
 * Every refusal the API lists (apps/api/src/modules/imports/README.md) gets its own text; the rest is "failed" (an apply with an
 * unknown outcome says "may already have run"). Switches on `code` and `field`, never on the message (the server never quotes the export).
 */
export function failureOf(error: unknown, applying: boolean): Failure {
  if (isApiError(error)) {
    const field = error.field;
    switch (error.code) {
      case 'payload_too_large': return { key: field === 'body.url' ? 'errPayloadUrl' : 'errPayloadFile' };
      case 'limit_reached': return { key: 'errLimit' };
      case 'rate_limited': {
        const seconds = retryAfterSeconds(error.headers.get('retry-after'));
        return seconds === null ? { key: 'errRateUnknown' } : { key: 'errRate', seconds };
      }
      case 'target_blocked': return { key: 'errBlocked' };
      case 'validation_failed':
        if (field === 'body.token') return { key: 'errToken' };
        if (field === 'body.file') return { key: 'errValidationFile' };
        if (field === 'body.url') return { key: 'errValidationUrl' };
        return { key: 'errValidation' };
      case 'unsupported': return { key: field === 'body.url' ? 'errUnsupportedUrl' : 'errUnsupportedFile' };
      case 'forbidden': return { key: 'errForbidden' };
      // An apply keeps its key across retries. `idempotency_in_progress`: the first attempt with this key is still running (or its
      // answer was not kept); the key stays, the retry replays it. `idempotency_conflict`: the key was used with another body (a token
      // sent once and not the next time); the key is renewed, the retry runs the import again and what exists is skipped.
      // A dry run sends a fresh key every time, so neither can be its own: it gets the generic text below.
      case 'idempotency_in_progress':
        if (applying) return { key: 'errInProgress' };
        break;
      case 'idempotency_conflict':
        if (applying) return { key: 'errKeyConflict' };
        break;
      default: break;
    }
  }
  return { key: applying && mayHaveBeenApplied(error) ? 'errMaybe' : 'errGeneric' };
}
