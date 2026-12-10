// Parameters of the re-verification of confirmed domains (T-277). BUSINESS_LOGIC 12 says how a domain is confirmed (DNS TXT or a
// file) but not how often a confirmation is looked at again nor how long a proof may be gone before the confirmation is released:
// both values are INTERIM here, the one place to change them, and an open question for the owner.

export interface ReverifyParams {
  /**
   * INTERIM (not in the spec): a confirmed domain is looked at again when its last look (`last_checked_at`, a look of the API or of this
   * sweep) is at least this old.
   */
  readonly intervalMs: number;
  /**
   * INTERIM (not in the spec): a confirmation is released only after its proof was definitely gone (`not_found`) at a look and is still
   * definitely gone at a look at least this long after the first one, with no look in between that found it. A look with no usable answer
   * (`unreachable`: SERVFAIL, time-out, refused, a 5xx) never counts as gone and never ends the wait; a look of the API that found the
   * proof (`domains.verify.outcome`, `statusPages.verifyDomain.outcome` with outcome `verified`) ends it.
   * OPEN (Q-24): a file-confirmed host that now resolves only to denied addresses (private, or Dozor's own, e.g. a CNAME to the Dozor
   * pages host) is `unreachable` for ever, so that confirmation is never released (probe.ts).
   */
  readonly graceMs: number;
}

export const INTERIM_REVERIFY_PARAMS: ReverifyParams = Object.freeze({
  intervalMs: 6 * 60 * 60 * 1000,
  graceMs: 72 * 60 * 60 * 1000,
});

/** The bounds a deployment may set; outside them the sweep refuses to start. */
export const INTERVAL_BOUNDS_MS = Object.freeze({ min: 60_000, max: 30 * 24 * 60 * 60 * 1000 });
export const GRACE_BOUNDS_MS = Object.freeze({ min: 0, max: 90 * 24 * 60 * 60 * 1000 });

export function validParams(params: ReverifyParams): ReverifyParams {
  const { intervalMs, graceMs } = params;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < INTERVAL_BOUNDS_MS.min || intervalMs > INTERVAL_BOUNDS_MS.max) {
    throw new RangeError(`domain reverify: intervalMs must be an integer between ${String(INTERVAL_BOUNDS_MS.min)} and ${String(INTERVAL_BOUNDS_MS.max)}`);
  }
  if (!Number.isSafeInteger(graceMs) || graceMs < GRACE_BOUNDS_MS.min || graceMs > GRACE_BOUNDS_MS.max) {
    throw new RangeError(`domain reverify: graceMs must be an integer between ${String(GRACE_BOUNDS_MS.min)} and ${String(GRACE_BOUNDS_MS.max)}`);
  }
  return Object.freeze({ intervalMs, graceMs });
}
