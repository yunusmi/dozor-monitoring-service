// The custom domain of a status page (BUSINESS_LOGIC 7, P1). Ownership is proved the way the domains module (T-086) proves any domain:
// a TXT record `_dozor-verification.<domain>` with `dozor-verification=<challenge>`. The challenge is the one of the company's row in
// domain_verifications for that name (created with method `dns` when the page first names the domain), so one proof serves the page
// and the limits of unconfirmed checks alike, and a domain the company confirmed already (DNS covers its subdomains, DOMAIN_RULES)
// makes the page confirmed at once. Routing (the CNAME to the pages host) is not checked here: see README (open with Q-67).
import type { z } from 'zod';
import type { DnsChallenge } from '@dozor/contracts/status-pages';
import { ApiError, FoundationError } from '../../app/index.ts';
import { expectedValue, newChallenge, TXT_PREFIX } from '../domains/challenge.ts';
import { MAX_DOMAINS } from '../domains/descriptors.ts';
import { DOMAIN_RULES, isHostVerified, MAX_DOMAIN_LENGTH, parseDomain } from '../domains/name.ts';
import { loadDomains, serialiseCompany, type StoredDomain } from '../domains/store.ts';
import type { Tenant } from './store.ts';

const REFUSALS = {
  domain_invalid: 'not a domain name of the public internet',
  domain_unicode: 'domains with non-Latin letters are not accepted yet',
  domain_special_use: 'a special-use or internal domain cannot be used',
} as const;

/** The custom domain of a request, normalised; null clears it. Refuses what the domains module would refuse. */
export function readCustomDomain(input: string | null): string | null {
  if (input === null) return null;
  const parsed = parseDomain(input, DOMAIN_RULES);
  if (!parsed.ok) throw new ApiError('validation_failed', REFUSALS[parsed.reason], { field: 'body.custom_domain' });
  if (TXT_PREFIX.length + 1 + parsed.domain.length > MAX_DOMAIN_LENGTH) {
    throw new ApiError('validation_failed', 'the domain is too long for a DNS record below it', { field: 'body.custom_domain' });
  }
  return parsed.domain;
}

export type Challenge = z.input<typeof DnsChallenge>;

export function challengeOf(row: Pick<StoredDomain, 'domain' | 'challenge'>): Challenge {
  return { type: 'TXT', name: `${TXT_PREFIX}.${row.domain}`, content: expectedValue(row.challenge) };
}

/** The domains of the company by name (one read for a whole list of pages). */
export async function domainsByName(tenant: Tenant): Promise<Map<string, StoredDomain>> {
  return new Map((await loadDomains(tenant)).map((row) => [row.domain, row]));
}

/** True when a confirmed domain of the company covers `domain` (itself, or a parent confirmed by DNS). */
export function coveredByConfirmed(domains: ReadonlyMap<string, StoredDomain>, domain: string): boolean {
  const confirmed = [...domains.values()].filter((row) => row.verifiedAt !== null).map((row) => ({ domain: row.domain, method: row.method }));
  return isHostVerified(confirmed, domain, DOMAIN_RULES);
}

/**
 * The row of domain_verifications for `domain`, created (method dns, a fresh challenge) when the company has none. Serialised on
 * the company row like the domains module, so the count and the duplicate check hold for two requests at once. `created` is true
 * when this call made the row (the caller audits it).
 */
export async function ensureDomainRow(tenant: Tenant, domain: string): Promise<{ readonly row: StoredDomain; readonly created: boolean }> {
  const before = (await domainsByName(tenant)).get(domain);
  if (before !== undefined) return { row: before, created: false };
  await serialiseCompany(tenant);
  const all = await domainsByName(tenant);
  const existing = all.get(domain);
  if (existing !== undefined) return { row: existing, created: false };
  if (all.size >= MAX_DOMAINS) throw new ApiError('limit_reached', `a company has at most ${String(MAX_DOMAINS)} domains`, { field: 'body.custom_domain' });
  const { models, transaction, orgId } = tenant;
  await models.DomainVerification.create({ orgId, domain, method: 'dns', challenge: newChallenge() }, { transaction });
  const row = (await domainsByName(tenant)).get(domain);
  if (row === undefined) throw new FoundationError('a domain written in this transaction is missing');
  return { row, created: true };
}
