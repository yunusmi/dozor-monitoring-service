// Limits for checks of domains whose ownership is not confirmed (BUSINESS_LOGIC 12).
// Open question Q-06 (O1 promises "no limits", BUSINESS_LOGIC 12 sets 20 checks and one run per 5 minutes):
// every number is a parameter without a default, nothing is decided here.

export interface UnverifiedDomainLimits {
  /** Shortest allowed interval between runs, in seconds. */
  readonly minIntervalSeconds: number;
  /** Most checks of unverified domains per company. */
  readonly maxChecksPerCompany: number;
}

export interface UnverifiedCheckRequest {
  /** True when the target domain is confirmed by DNS TXT or by a file. */
  readonly domainVerified: boolean;
  /** Checks of unverified domains the company already has (not counting this one). */
  readonly existingUnverifiedChecks: number;
  readonly intervalSeconds: number;
}

export type LimitViolation =
  | { readonly code: 'request_invalid'; readonly field: 'intervalSeconds' | 'existingUnverifiedChecks' }
  | { readonly code: 'interval_too_short'; readonly minIntervalSeconds: number; readonly intervalSeconds: number }
  | { readonly code: 'check_limit_reached'; readonly maxChecksPerCompany: number; readonly existingUnverifiedChecks: number };

export interface LimitDecision {
  readonly allowed: boolean;
  readonly violations: readonly LimitViolation[];
}

/** A verified domain is never limited here. Invalid limit values are a programming error and throw; invalid request values are denied. */
export function evaluateUnverifiedDomainLimits(limits: UnverifiedDomainLimits, req: UnverifiedCheckRequest): LimitDecision {
  if (!(limits.minIntervalSeconds >= 0 && Number.isFinite(limits.minIntervalSeconds)) || !(limits.maxChecksPerCompany >= 0)) {
    throw new RangeError('limits must be non-negative numbers');
  }
  const violations: LimitViolation[] = [];
  // Malformed request numbers (NaN, negative, infinite, fractional counts) are denied, never compared.
  const intervalOk = typeof req.intervalSeconds === 'number' && Number.isFinite(req.intervalSeconds) && req.intervalSeconds > 0;
  const countOk = Number.isSafeInteger(req.existingUnverifiedChecks) && req.existingUnverifiedChecks >= 0;
  if (!intervalOk) violations.push({ code: 'request_invalid', field: 'intervalSeconds' });
  if (!countOk) violations.push({ code: 'request_invalid', field: 'existingUnverifiedChecks' });
  if (!intervalOk || !countOk) return { allowed: false, violations };
  // Only a real `true` frees the domain from the limits; anything else is treated as unverified.
  if (req.domainVerified === true) return { allowed: true, violations: [] };
  if (req.intervalSeconds < limits.minIntervalSeconds) {
    violations.push({
      code: 'interval_too_short',
      minIntervalSeconds: limits.minIntervalSeconds,
      intervalSeconds: req.intervalSeconds,
    });
  }
  if (req.existingUnverifiedChecks >= limits.maxChecksPerCompany) {
    violations.push({
      code: 'check_limit_reached',
      maxChecksPerCompany: limits.maxChecksPerCompany,
      existingUnverifiedChecks: req.existingUnverifiedChecks,
    });
  }
  return { allowed: violations.length === 0, violations };
}
