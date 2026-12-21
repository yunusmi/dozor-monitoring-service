// The limits of the free service on checks of domains a company has not confirmed (BUSINESS_LOGIC 12): for the checks module
// (T-166), which calls `enforceUnverifiedDomainLimits` in the transaction of a creation or change of a cloud check, after it counted
// the other cloud checks of the company whose target no confirmed domain covers (`isHostVerified`). The decision is core's
// (`evaluateUnverifiedDomainLimits`); this file reads the confirmed domains and turns a refusal into an error of the API.
import { type LimitJudge, UNCONFIRMED_DOMAIN_LIMITS } from '@dozor/core/checks';
import { evaluateUnverifiedDomainLimits, type UnverifiedDomainLimits } from '@dozor/core/config';
import type { TenantScope } from '@dozor/database/client';
import { type ApiModels, ApiError } from '../../app/index.ts';
import { DOMAIN_RULES, type DomainRules, isHostVerified, type VerifiedDomain } from './name.ts';

/**
 * Q-06 (O1 promises "no limits on checks", BUSINESS_LOGIC 12 sets these numbers). PLACEHOLDER with the numbers of BUSINESS_LOGIC 12:
 * one run per 5 minutes and 20 checks per company. The one place to change them is core (@dozor/core/checks UNCONFIRMED_DOMAIN_LIMITS,
 * T-353), which the worker's pause of revoked domains reads as well.
 */
export const UNVERIFIED_DOMAIN_LIMITS: UnverifiedDomainLimits = UNCONFIRMED_DOMAIN_LIMITS;

/** The decision of the limits for one unconfirmed check, as core's pause plans take it (T-353): allowed beside `existing` others. */
export const allowedUnconfirmed: LimitJudge = (intervalSeconds, existing) =>
  evaluateUnverifiedDomainLimits(UNVERIFIED_DOMAIN_LIMITS, { domainVerified: false, existingUnverifiedChecks: existing, intervalSeconds }).allowed;

/** The confirmed domains of the company, in the transaction of the request. */
export async function loadVerifiedDomains(tenant: TenantScope<ApiModels>): Promise<VerifiedDomain[]> {
  const { models, transaction } = tenant;
  const rows = await models.DomainVerification.findAll({ attributes: ['domain', 'method', 'verifiedAt'], transaction });
  return rows.filter((row) => row.verifiedAt !== null).map((row) => ({ domain: row.domain, method: row.method }));
}

export interface CheckTarget {
  /** The host the cloud check reaches (from its address), lower case; an IP address is never confirmed. */
  readonly host: string;
  readonly intervalSeconds: number;
  /** Other cloud checks of the company whose host no confirmed domain covers, not counting this one. */
  readonly existingUnverifiedChecks: number;
}

export interface LimitOptions {
  readonly limits: UnverifiedDomainLimits;
  readonly rules: DomainRules;
  /** The request field of the interval, for the error (`body.interval_s`). */
  readonly intervalField: string;
}

const DEFAULT_OPTIONS: LimitOptions = { limits: UNVERIFIED_DOMAIN_LIMITS, rules: DOMAIN_RULES, intervalField: 'body.interval_s' };

/**
 * Throws when a check of `target` is not allowed: `validation_failed` for malformed numbers (never compared, never allowed),
 * `domain_not_verified` for an interval below the limit, `limit_reached` when the company has the most such checks already.
 * The messages name the limits, never the host.
 */
export function checkUnverifiedDomainLimits(verified: readonly VerifiedDomain[], target: CheckTarget, options: LimitOptions = DEFAULT_OPTIONS): void {
  const domainVerified = typeof target.host === 'string' && isHostVerified(verified, target.host, options.rules);
  const decision = evaluateUnverifiedDomainLimits(options.limits, {
    domainVerified,
    existingUnverifiedChecks: target.existingUnverifiedChecks,
    intervalSeconds: target.intervalSeconds,
  });
  if (decision.allowed) return;
  const [first] = decision.violations;
  switch (first?.code) {
    case 'interval_too_short':
      throw new ApiError(
        'domain_not_verified',
        `a check of a domain the company has not confirmed runs at most once per ${String(first.minIntervalSeconds)} seconds`,
        { field: options.intervalField },
      );
    case 'check_limit_reached':
      throw new ApiError('limit_reached', `a company has at most ${String(first.maxChecksPerCompany)} checks of domains it has not confirmed`);
    default:
      // request_invalid, or a refusal without a reason: never allowed.
      throw new ApiError('validation_failed', 'the check cannot be judged against the limits', { field: options.intervalField });
  }
}

/** `checkUnverifiedDomainLimits` with the confirmed domains read in the transaction of the request. */
export async function enforceUnverifiedDomainLimits(tenant: TenantScope<ApiModels>, target: CheckTarget, options: LimitOptions = DEFAULT_OPTIONS): Promise<void> {
  checkUnverifiedDomainLimits(await loadVerifiedDomains(tenant), target, options);
}
