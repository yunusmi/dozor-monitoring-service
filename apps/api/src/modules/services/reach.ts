// The limits of unconfirmed domains (BUSINESS_LOGIC 12, Q-06) after a change that is not a save of a check (T-213): an address of a
// service set or switched on, an environment copied or restored, a confirmed domain deleted. Each can move a cloud check onto a host no
// confirmed domain covers without the check itself being saved. Such a check is judged as the checks module judges a saved one
// (checks/unverified.ts: the same hosts, the same count of the other unconfirmed checks of the company, the same errors of
// domains/limits.ts); a refusal fails the whole change (Q-06 is open: refused, never paused; the decision of T-199 for checks).
//
// A check is judged when it reaches, after the change, an unconfirmed host that it did not reach unconfirmed before: a new host, or a
// host whose domain was deleted. A check that stays on the unconfirmed hosts it had is not judged again (it was judged when it got them).
// The caller holds the company row NO KEY UPDATE (serialiseCompany), taken first, so that no save of a check of the company can pass
// the count at the same time (the order of checks.create and of backend.md).
import { FoundationError } from '../../app/index.ts';
import { runEnvIdsOf } from '../checks/not-running.ts';
import { loadAllChecks, type StoredCheck } from '../checks/store.ts';
import { hostsOf, subjectToLimits } from '../checks/unverified.ts';
import { checkUnverifiedDomainLimits, type LimitOptions, loadVerifiedDomains, UNVERIFIED_DOMAIN_LIMITS } from '../domains/limits.ts';
import { DOMAIN_RULES, isHostVerified, type VerifiedDomain } from '../domains/name.ts';
import { loadServices, type StoredService, type Tenant } from './store.ts';

/** The options of the checks module: the same numbers, the same coverage and the same error (field `body.interval_s`). */
export const REACH_OPTIONS: LimitOptions = Object.freeze({ limits: UNVERIFIED_DOMAIN_LIMITS, rules: DOMAIN_RULES, intervalField: 'body.interval_s' });

/** The hosts each check reaches with the given rows of its service and the live environments of the company (hostsOf of checks). */
export function hostsByCheck(checks: readonly StoredCheck[], services: ReadonlyMap<string, StoredService>, companyEnvIds: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const check of checks) {
    const service = services.get(check.serviceId);
    if (service !== undefined) out.set(check.id, hostsOf(check, service.envs, runEnvIdsOf(check, service, companyEnvIds)));
  }
  return out;
}

export interface Coverage {
  /** The confirmed domains after the change. */
  readonly now: readonly VerifiedDomain[];
  /** The confirmed domains before the change (the same list unless a domain was deleted). */
  readonly before: readonly VerifiedDomain[];
}

/**
 * The first host `hostsNow` has that no confirmed domain covers now and that the check did not reach unconfirmed before (not among
 * `hostsBefore`, or covered then); undefined when there is none. An empty host (an address that does not parse) is never covered.
 */
export function newlyUnconfirmed(hostsNow: readonly string[], hostsBefore: readonly string[], coverage: Coverage, options: LimitOptions = REACH_OPTIONS): string | undefined {
  const covered = (list: readonly VerifiedDomain[], host: string): boolean => isHostVerified(list, host, options.rules);
  return hostsNow.find((host) => !covered(coverage.now, host) && !(hostsBefore.includes(host) && !covered(coverage.before, host)));
}

export interface CompanyCount {
  /** Checks of the company subject to the limits that reach a host no confirmed domain covers now (fail closed: see below). */
  readonly count: number;
  /** The ids of the checks in `count`. */
  readonly counted: ReadonlySet<string>;
  /** More checks than `scan`: the rest is unknown, so the company counts as at the limit. */
  readonly over: boolean;
}

/**
 * Counts as countOthers of the checks module: at most `scan` rows (`company` holds up to scan + 1 of them), checks subject to the
 * limits with a host no confirmed domain covers; a check whose service is not there cannot be judged and is counted.
 */
export function countUnconfirmed(
  company: readonly StoredCheck[],
  scan: number,
  services: ReadonlyMap<string, StoredService>,
  companyEnvIds: readonly string[],
  verified: readonly VerifiedDomain[],
  options: LimitOptions = REACH_OPTIONS,
): CompanyCount {
  const counted = new Set<string>();
  const hosts = hostsByCheck(company.slice(0, scan), services, companyEnvIds);
  for (const check of company.slice(0, scan)) {
    if (!subjectToLimits(check)) continue;
    const reached = hosts.get(check.id);
    if (reached === undefined || reached.some((host) => !isHostVerified(verified, host, options.rules))) counted.add(check.id);
  }
  return { count: counted.size, counted, over: company.length > scan };
}

export interface Moved {
  readonly check: StoredCheck;
  /** The unconfirmed host it reaches now (newlyUnconfirmed). */
  readonly host: string;
}

/**
 * Throws the error of the checks module for the first moved check that may not reach its host: `domain_not_verified` for an
 * interval under the limit, `limit_reached` when the company has the most such checks without it. The others are counted without
 * the check itself, as a save of it would count them; over the scan they are at least the limit (fail closed).
 */
export function judgeMoved(moved: readonly Moved[], company: CompanyCount, coverage: Coverage, options: LimitOptions = REACH_OPTIONS): void {
  for (const { check, host } of moved) {
    const others = company.count - (company.counted.has(check.id) ? 1 : 0);
    const existingUnverifiedChecks = company.over ? Math.max(others, options.limits.maxChecksPerCompany) : others;
    checkUnverifiedDomainLimits(coverage.now, { host, intervalSeconds: check.intervalS, existingUnverifiedChecks }, options);
  }
}

export interface ReachChange {
  /**
   * The checks the change may have moved, read after it (those of the services it changed), or 'company': every check of the company
   * (a confirmed domain deleted; over the scan the change is refused, fail closed: an unread check may be one of them).
   */
  readonly candidates: readonly StoredCheck[] | 'company';
  /** The hosts of each candidate before the change; null: the same hosts as now (only the coverage changed). A check not in it had none. */
  readonly hostsBefore: ReadonlyMap<string, readonly string[]> | null;
  /** The confirmed domains before the change; undefined: those of now. */
  readonly verifiedBefore?: readonly VerifiedDomain[];
  /** The live environments of the company after the change. */
  readonly companyEnvIds: readonly string[];
  /** How many checks of the company are read at most (COUNT_SCAN_LIMIT of the checks module). */
  readonly scan: number;
}

/** Judges the cloud checks a change moved onto unconfirmed hosts, in the transaction of the change, after it was written. */
export async function enforceReach(tenant: Tenant, change: ReachChange, options: LimitOptions = REACH_OPTIONS): Promise<void> {
  const now = await loadVerifiedDomains(tenant);
  const coverage: Coverage = { now, before: change.verifiedBefore ?? now };
  const explicit = change.candidates === 'company' ? null : change.candidates.filter((check) => subjectToLimits(check));
  const services = new Map<string, StoredService>();
  const addServices = async (ids: Iterable<string>): Promise<void> => {
    const missing = [...new Set(ids)].filter((id) => !services.has(id));
    for (const service of await loadServices(tenant, missing)) services.set(service.id, service);
  };

  // The checks of the services changed first: most changes move none of them, and then the company is not read at all.
  let moved: Moved[] = [];
  if (explicit !== null) {
    await addServices(explicit.map((check) => check.serviceId));
    moved = movedOf(explicit, services, change, coverage, options);
    if (moved.length === 0) return;
  }
  const company = await loadAllChecks(tenant, change.scan + 1);
  await addServices(company.slice(0, change.scan).map((check) => check.serviceId));
  const count = countUnconfirmed(company, change.scan, services, change.companyEnvIds, coverage.now, options);
  if (explicit === null) {
    // Every check of the company is a candidate; one that was not read may have moved.
    if (count.over) failClosed(coverage, options);
    moved = movedOf(company.slice(0, change.scan), services, change, coverage, options);
  }
  judgeMoved(moved, count, coverage, options);
}

function movedOf(checks: readonly StoredCheck[], services: ReadonlyMap<string, StoredService>, change: ReachChange, coverage: Coverage, options: LimitOptions): Moved[] {
  const out: Moved[] = [];
  for (const check of checks) {
    if (!subjectToLimits(check)) continue;
    const service = services.get(check.serviceId);
    // A service deleted meanwhile took its checks with it (cascade): nothing moved. In the count such a check is counted (fail closed).
    if (service === undefined) continue;
    const hostsNow = hostsOf(check, service.envs, runEnvIdsOf(check, service, change.companyEnvIds));
    const hostsBefore = change.hostsBefore === null ? hostsNow : (change.hostsBefore.get(check.id) ?? []);
    const host = newlyUnconfirmed(hostsNow, hostsBefore, coverage, options);
    if (host !== undefined) out.push({ check, host });
  }
  return out;
}

/** The refusal of a company with more checks than are read: the count is unknown, so it is at the limit (as countOthers judges it). */
function failClosed(coverage: Coverage, options: LimitOptions): never {
  // An empty host is never covered and the interval is the shortest allowed: only the count can refuse, and it is at the limit.
  checkUnverifiedDomainLimits(coverage.now, { host: '', intervalSeconds: options.limits.minIntervalSeconds, existingUnverifiedChecks: options.limits.maxChecksPerCompany }, options);
  throw new FoundationError('a count at the limit of unconfirmed checks was allowed');
}
