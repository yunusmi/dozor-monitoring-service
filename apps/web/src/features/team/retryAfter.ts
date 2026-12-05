import { isApiError } from '../../app/public';

/** A wait longer than this is not a rate limit of this server (the daily cap lasts hours); it is shown as "later", never as days. */
const RETRY_AFTER_MAX_SECONDS = 48 * 3600;

/** How a wait is told to a person: the unit and how many of it, rounded UP so nobody retries too early. */
export interface Wait {
  unit: 'seconds' | 'minutes' | 'hours';
  count: number;
}

/**
 * The wait of a 429 `rate_limited` answer, from the `Retry-After` header the API client keeps on the error. Only whole seconds from 1 to
 * 48 hours count (the API sends integer seconds); a missing, malformed (NaN, negative, decimal, an HTTP-date), zero or absurd value gives
 * null and the caller says "try later", never a guess.
 */
export function retryAfterOf(error: unknown): Wait | null {
  if (!isApiError(error, 'rate_limited') || !(error.headers instanceof Headers)) return null;
  const raw = error.headers.get('retry-after')?.trim();
  if (raw === undefined || !/^\d{1,7}$/.test(raw)) return null;
  const seconds = Number(raw);
  if (seconds < 1 || seconds > RETRY_AFTER_MAX_SECONDS) return null;
  if (seconds < 60) return { unit: 'seconds', count: seconds };
  if (seconds < 3600) return { unit: 'minutes', count: Math.ceil(seconds / 60) };
  return { unit: 'hours', count: Math.ceil(seconds / 3600) };
}
