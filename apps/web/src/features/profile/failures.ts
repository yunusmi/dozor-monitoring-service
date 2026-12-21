import { isApiError } from '../../app/public';

/** The call may have reached the server although no answer came (timeout, 5xx, an unreadable 2xx): "not saved" would be a guess. */
export function mayHaveBeenApplied(error: unknown): boolean {
  if (isApiError(error)) return error.mayHaveBeenApplied || error.status >= 500 || error.status === 408 || error.code === 'invalid_response';
  if (typeof error !== 'object' || error === null) return false;
  return ('mayHaveBeenApplied' in error && error.mayHaveBeenApplied === true) || ('name' in error && error.name === 'TimeoutError');
}
