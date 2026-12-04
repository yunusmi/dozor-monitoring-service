// The limits of the ping endpoints (beside the ones of every route, rate-limit.ts). A ping URL needs no login, so it has two windows
// of its own, both refuse at once with 429 and Retry-After (nothing is queued):
//  - by address (an IPv6 address by its /64), counted before the request is read or the token looked up, so unknown tokens count too;
//  - by token (the check), counted after the token is found, so one job (or a leaked URL) cannot fill the table of signals.
// Q-72 is open: every number is a parameter of `heartbeatModule`, the defaults are conservative. The windows are far
// above a cron job (a few signals per run) and workers of one customer that ping the same second. A REFUSED ping is never recorded,
// so a job whose signals are all refused is reported as a missed heartbeat by the sweep. Customers behind one NAT or proxy share the address window (README, Q-72).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendError } from '../../app/error-filter.ts';
import { ApiError, mapError } from '../../app/errors.ts';
import { addressKey, RateLimiter, type RateLimit } from '../../app/rate-limit.ts';

export interface HeartbeatRules {
  /** Signals from one address (any token, also unknown ones). */
  readonly address: RateLimit;
  /** Signals of one check. */
  readonly token: RateLimit;
}

export const DEFAULT_RULES: HeartbeatRules = {
  address: { limit: 600, windowMs: 60_000 },
  token: { limit: 120, windowMs: 60_000 },
};

/** The two limiters of one API process. */
export class HeartbeatLimits {
  readonly address: RateLimiter;
  readonly token: RateLimiter;

  constructor(rules: HeartbeatRules) {
    for (const rule of [rules.address, rules.token]) {
      if (!Number.isInteger(rule.limit) || rule.limit < 1 || !Number.isFinite(rule.windowMs) || rule.windowMs < 1) {
        throw new RangeError('a heartbeat limit needs a positive integer count and a positive window');
      }
    }
    this.address = new RateLimiter(rules.address);
    this.token = new RateLimiter(rules.token);
  }
}

interface AddressedRequest extends IncomingMessage {
  readonly ip?: string;
}

/** The Express middleware of the address window: 429 with Retry-After before anything is read. `now` is the clock of the API. */
export function addressGate(limits: HeartbeatLimits, now: () => Date): (request: AddressedRequest, response: ServerResponse, next: () => void) => void {
  return (request, response, next) => {
    const retryAfter = limits.address.hit(`hb:${addressKey(request.ip ?? request.socket.remoteAddress)}`, now().getTime());
    if (retryAfter === null) {
      next();
      return;
    }
    sendError(response, mapError(new ApiError('rate_limited', 'too many requests, try again later', { headers: { 'retry-after': String(retryAfter) } })));
  };
}
