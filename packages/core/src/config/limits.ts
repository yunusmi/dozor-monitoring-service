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
  | { readonly code: 'interval_too_short'; readonly minIntervalSeconds: number; readonly intervalSeconds: number }
  | { readonly code: 'check_limit_reached'; readonly maxChecksPerCompany: number; readonly existingUnverifiedChecks: number };

export interface LimitDecision {
  readonly allowed: boolean;
  readonly violations: readonly LimitViolation[];
}

/** A verified domain is never limited here. Invalid limit values are a programming error and throw. */
export function evaluateUnverifiedDomainLimits(limits: UnverifiedDomainLimits, req: UnverifiedCheckRequest): LimitDecision {
  if (!(limits.minIntervalSeconds >= 0) || !(limits.maxChecksPerCompany >= 0)) {
    throw new RangeError('limits must be non-negative numbers');
  }
  if (req.domainVerified) return { allowed: true, violations: [] };
  const violations: LimitViolation[] = [];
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
