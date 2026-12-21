// The limits of the free service on checks of domains a company has not confirmed (BUSINESS_LOGIC 12, Q-06) as the checks module
// applies them: which hosts a check reaches, whether the check is subject to the limits at all, and how many OTHER checks of the
// company are subject to them and reach a host no confirmed domain covers. The decision and the numbers are those of domains/limits.ts.
// What a check reaches and whether it is subject are core's (@dozor/core/checks reach.ts, T-353: shared with the worker's sweep).
import { CLOUD_REGIONS } from '@dozor/contracts/common';
import { AGENT_CHECKS_EXEMPT as CORE_AGENT_CHECKS_EXEMPT, hostsOf as coreHostsOf, type SubjectRules, subjectToLimits as coreSubjectToLimits } from '@dozor/core/checks';
import type { JsonObject } from '@dozor/database/models/core';
import { enforceUnverifiedDomainLimits, loadVerifiedDomains, UNVERIFIED_DOMAIN_LIMITS } from '../domains/limits.ts';
import { DOMAIN_RULES, isHostVerified, type VerifiedDomain } from '../domains/name.ts';
import { loadServices, type StoredEnv, type StoredService } from '../services/store.ts';
import { runEnvIdsOf } from './not-running.ts';
import { loadAllChecks, loadCloudPaused, type StoredCheck, type Tenant } from './store.ts';

/** Q-06 (open), core's PLACEHOLDER: an agent-only check is exempt from the limits of unconfirmed domains. */
export const AGENT_CHECKS_EXEMPT: boolean = CORE_AGENT_CHECKS_EXEMPT;

/** What subjectToLimits reads: the cloud locations of the contracts and AGENT_CHECKS_EXEMPT. */
export const SUBJECT_RULES: SubjectRules = Object.freeze({ cloudLocations: CLOUD_REGIONS, agentChecksExempt: AGENT_CHECKS_EXEMPT });

/** At most this many checks of a company are looked at when counting; more and the count is treated as over the limit (fail closed). */
export const COUNT_SCAN = 20_000;
/** Injection token of that number (tests lower it). */
export const COUNT_SCAN_LIMIT = Symbol('dozor.checks.count-scan');

/** The part of a check the limits look at. */
export interface Target {
  readonly kind: string;
  readonly config: JsonObject;
  readonly runFrom: readonly string[];
  readonly envIds: readonly string[] | null;
  readonly intervalS: number;
}

/** Is the check subject to the limits at all: a heartbeat reaches nothing; an agent-only check is exempt (AGENT_CHECKS_EXEMPT). */
export function subjectToLimits(check: Pick<Target, 'kind' | 'runFrom'>): boolean {
  return coreSubjectToLimits(check, SUBJECT_RULES);
}

/**
 * Every host a check reaches: one per environment it runs in for an HTTP check (the base URL of the service there), the address in
 * the config for the others. Empty for a check that reaches nothing (a heartbeat, an HTTP check without an address).
 */
export function hostsOf(check: Target, envs: readonly StoredEnv[], runEnvIds: readonly string[]): string[] {
  return coreHostsOf(check, envs, runEnvIds);
}

const firstUnverified = (verified: readonly VerifiedDomain[], hosts: readonly string[]): string | undefined => hosts.find((host) => !isHostVerified(verified, host, DOMAIN_RULES));

/**
 * How many of the OTHER checks of the company are subject to the limits and reach a host no confirmed domain covers. A check whose
 * cloud runs are paused (T-353) runs nothing from the cloud and is not counted: it takes a place again only when it is resumed, by a
 * confirmation that covers it (then it is no unconfirmed check) or by a save that this count allows.
 */
async function countOthers(tenant: Tenant, verified: readonly VerifiedDomain[], excludeId: string | null, companyEnvIds: readonly string[], scan: number): Promise<number> {
  const raw = await loadAllChecks(tenant, scan + 1);
  // More rows than looked at (judged on the rows as loaded, before any is dropped): the rest is unknown, so the company counts as at the limit.
  const over = raw.length > scan;
  const paused = await loadCloudPaused(tenant);
  const checks = raw.slice(0, scan).filter((check: StoredCheck) => check.id !== excludeId && subjectToLimits(check) && !paused.has(check.id));
  const services = new Map<string, StoredService>();
  for (const service of await loadServices(tenant, [...new Set(checks.map((check) => check.serviceId))])) services.set(service.id, service);
  let count = 0;
  for (const check of checks) {
    const service = services.get(check.serviceId);
    // A check whose service is not there cannot be judged: counted (fail closed).
    if (service === undefined) {
      count += 1;
      continue;
    }
    if (firstUnverified(verified, hostsOf(check, service.envs, runEnvIdsOf(check, service, companyEnvIds))) !== undefined) count += 1;
  }
  return over ? Math.max(count, UNVERIFIED_DOMAIN_LIMITS.maxChecksPerCompany) : count;
}

/**
 * Throws `domain_not_verified` (field `body.interval_s`) or `limit_reached` when `check` may not be saved: it is subject to the
 * limits and one of its hosts no confirmed domain covers. `excludeId` is the stored check being changed. The caller holds the
 * company row (NO KEY UPDATE) so that two saves of one company cannot both pass the count.
 */
export async function enforceLimits(tenant: Tenant, check: Target, service: StoredService, companyEnvIds: readonly string[], excludeId: string | null, scan: number = COUNT_SCAN): Promise<void> {
  if (!subjectToLimits(check)) return;
  const verified = await loadVerifiedDomains(tenant);
  const host = firstUnverified(verified, hostsOf(check, service.envs, runEnvIdsOf(check, service, companyEnvIds)));
  if (host === undefined) return;
  const existingUnverifiedChecks = await countOthers(tenant, verified, excludeId, companyEnvIds, scan);
  await enforceUnverifiedDomainLimits(tenant, { host, intervalSeconds: check.intervalS, existingUnverifiedChecks });
}
