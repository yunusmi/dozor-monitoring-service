// The limits of the free service on checks of domains a company has not confirmed (BUSINESS_LOGIC 12, Q-06) as the checks module
// applies them: which hosts a check reaches, whether the check is subject to the limits at all, and how many OTHER checks of the
// company are subject to them and reach a host no confirmed domain covers. The decision and the numbers are those of domains/limits.ts.
import type { JsonObject } from '@dozor/database/models/core';
import { enforceUnverifiedDomainLimits, loadVerifiedDomains, UNVERIFIED_DOMAIN_LIMITS } from '../domains/limits.ts';
import { DOMAIN_RULES, isHostVerified, type VerifiedDomain } from '../domains/name.ts';
import { loadServices, type StoredEnv, type StoredService } from '../services/store.ts';
import { runEnvIdsOf } from './not-running.ts';
import { loadAllChecks, type StoredCheck, type Tenant } from './store.ts';
import { viaOf } from './validate.ts';

/**
 * Q-06 (open): a check that runs only through agents sits inside the customer network and reaches nothing of the public internet
 * from Dozor, so it is exempt from the limits of unconfirmed domains. A PLACEHOLDER decision: false makes agent checks subject to the
 * same limits (their hosts judged as they are written). The one place to change it.
 */
export const AGENT_CHECKS_EXEMPT = true;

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
  if (check.kind === 'heartbeat') return false;
  return viaOf(check.runFrom) === 'cloud' || !AGENT_CHECKS_EXEMPT;
}

const lowerHost = (host: string): string => host.toLowerCase();

/** The host of a URL; an address that does not parse is the empty host, which no domain covers (fail closed). */
function urlHost(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    return lowerHost(new URL(value).hostname);
  } catch {
    return '';
  }
}

/** The host of `host:port` or `[v6]:port` (a broker). */
function brokerHost(value: unknown): string {
  if (typeof value !== 'string') return '';
  const at = value.lastIndexOf(':');
  return lowerHost((at <= 0 ? value : value.slice(0, at)).replace(/^\[(.*)\]$/u, '$1'));
}

const stringHost = (value: unknown): string => (typeof value === 'string' ? lowerHost(value) : '');

/**
 * Every host a check reaches: one per environment it runs in for an HTTP check (the base URL of the service there), the address in
 * the config for the others. Empty for a check that reaches nothing (a heartbeat, an HTTP check without an address).
 */
export function hostsOf(check: Target, envs: readonly StoredEnv[], runEnvIds: readonly string[]): string[] {
  const out = new Set<string>();
  const { config } = check;
  switch (check.kind) {
    case 'http':
      for (const env of envs) if (runEnvIds.includes(env.envId) && env.baseUrl !== null) out.add(urlHost(env.baseUrl));
      break;
    case 'ssl':
    case 'tcp':
    case 'postgres':
    case 'redis':
      out.add(stringHost(config['host']));
      break;
    case 'dns':
      out.add(stringHost(config['name']));
      break;
    case 'kafka': {
      const brokers = config['brokers'];
      if (Array.isArray(brokers)) for (const broker of brokers) out.add(brokerHost(broker));
      else out.add('');
      break;
    }
    case 'rabbitmq':
      out.add(urlHost(config['mgmt_url']));
      break;
    case 'k8s':
      out.add(urlHost(config['api_url']));
      break;
    case 'node':
      out.add(urlHost(config['url']));
      break;
    default:
      break;
  }
  return [...out];
}

const firstUnverified = (verified: readonly VerifiedDomain[], hosts: readonly string[]): string | undefined => hosts.find((host) => !isHostVerified(verified, host, DOMAIN_RULES));

/** How many of the OTHER checks of the company are subject to the limits and reach a host no confirmed domain covers. */
async function countOthers(tenant: Tenant, verified: readonly VerifiedDomain[], excludeId: string | null, companyEnvIds: readonly string[], scan: number): Promise<number> {
  const raw = await loadAllChecks(tenant, scan + 1);
  // More rows than looked at (judged on the rows as loaded, before any is dropped): the rest is unknown, so the company counts as at the limit.
  const over = raw.length > scan;
  const checks = raw.slice(0, scan).filter((check: StoredCheck) => check.id !== excludeId && subjectToLimits(check));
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
