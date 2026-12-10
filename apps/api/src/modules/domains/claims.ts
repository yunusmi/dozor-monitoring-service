// The status page claims a confirmed domain covered (T-356, found during the T-309 review). When the domains screen ends a confirmation
// (a look that finds the proof gone revokes the row, settleLook; DELETE /domains/{id} removes a confirmed row), every status page of the
// company whose `domain_verified_at` rested on that row and that no other confirmed domain of the company covers loses it in the same
// transaction: the unique verified claim on the name (status_pages_custom_domain_key) is free for its new owner at once, not after the
// worker's sweep (T-277). The caller drops the released names from the domain look-up of this process after the COMMIT
// (public/domains.ts `evictDomains`); other processes within their 30 s.
// Coverage is the one of name.ts (`covers`, DOMAIN_RULES: DNS covers the names below it, a file only its host), the rule of the status
// pages (status/domain.ts) and of the worker's sweep (decide.ts COVERAGE), whose SQL predicate is repeated here.
// Lock order of T-277: the company KEY SHARE, then the pages FOR NO KEY UPDATE in id order (`lockCoveredClaims`; a deletion takes the
// company NO KEY UPDATE only after them, as the status editor does after its page), then every domain row of the company FOR NO KEY
// UPDATE in id order (store.ts `lockDomains`), so "covered by another confirmed domain" reads the latest committed rows and two such
// changes of one company (here or in the worker) cannot deadlock.
import { type AuditRecorder, FoundationError } from '../../app/index.ts';
import { dateOrNull, str } from '../public/rows.ts';
import { covers, type DomainRules, isHostVerified, type VerifiedDomain } from './name.ts';
import type { Tenant } from './store.ts';

/** The action of the audit entry of a released page, the one the worker's sweep writes (T-277). */
export const PAGE_RELEASED_ACTION = 'statusPages.domain.released';

/** Why a claim was released: a look of the domains screen found the proof gone, or the confirmed domain was deleted. */
export type ReleaseReason = 'proof_gone' | 'domain_deleted';

/** A status page named by a domain, read under its lock: its name and the time it was confirmed (null: not confirmed). */
export interface Claim {
  readonly id: string;
  readonly customDomain: string;
  readonly domainVerifiedAt: Date | null;
}

/** A claim to release: a confirmed page. */
export type ConfirmedClaim = Claim & { readonly domainVerifiedAt: Date };

/**
 * $1 company, $2 the domain, $3 whether it covers the names below it, $4 '.' || $2, $5 the length of $4. Every page by its name,
 * confirmed or not: a page another transaction is confirming right now is waited for and read as committed (READ COMMITTED reads
 * the latest version of a row it waited for, but a filter on `domain_verified_at` would skip a page unconfirmed in its snapshot
 * without waiting). The caller keeps the confirmed ones.
 */
export const COVERED_CLAIMS_SQL = `SELECT id, custom_domain, domain_verified_at FROM status_pages
  WHERE org_id = $1 AND (custom_domain = $2 OR ($3::boolean AND right(custom_domain, $5::int) = $4))
  ORDER BY id FOR NO KEY UPDATE`;

export const RELEASE_CLAIM_SQL = 'UPDATE status_pages SET domain_verified_at = NULL WHERE org_id = $1 AND id = $2 AND domain_verified_at IS NOT NULL RETURNING id';

/** The pages of the company that `domain` covers by `rules`, confirmed or not, locked in id order (the second step of the lock order). */
export async function lockCoveredClaims(tenant: Tenant, domain: VerifiedDomain, rules: DomainRules): Promise<Claim[]> {
  const below = `.${domain.domain}`;
  const rows = await tenant.query(COVERED_CLAIMS_SQL, [tenant.orgId, domain.domain, rules.coverage[domain.method] === 'subdomains', below, below.length]);
  return rows.map((row) => ({ id: str(row, 'id'), customDomain: str(row, 'custom_domain'), domainVerifiedAt: dateOrNull(row, 'domain_verified_at') }));
}

const isConfirmed = (claim: Claim): claim is ConfirmedClaim => claim.domainVerifiedAt !== null;

/** The confirmed domains among `rows`. */
export function confirmedOf(rows: readonly { readonly domain: string; readonly method: 'dns' | 'file'; readonly verifiedAt: Date | null }[]): VerifiedDomain[] {
  return rows.filter((row) => row.verifiedAt !== null).map((row) => ({ domain: row.domain, method: row.method }));
}

/** The confirmed claims `ended` covered that none of `remaining` (the confirmed domains of the company after the change) covers. */
export function uncoveredClaims(claims: readonly Claim[], ended: VerifiedDomain, remaining: readonly VerifiedDomain[], rules: DomainRules): ConfirmedClaim[] {
  return claims.filter(isConfirmed).filter((claim) => covers(ended, claim.customDomain, rules) && !isHostVerified(remaining, claim.customDomain, rules));
}

/**
 * Clears `domain_verified_at` of the locked `claims` and audits each (`statusPages.domain.released`). The entry carries the released
 * name under `after.domain` (a key that changes: the audit diff keeps only those), the domain row and the reason. Returns the released
 * names for the eviction after the COMMIT.
 */
export async function releaseClaims(tenant: Tenant, audit: AuditRecorder, claims: readonly ConfirmedClaim[], cause: { readonly domainId: string; readonly reason: ReleaseReason }): Promise<string[]> {
  const released: string[] = [];
  for (const claim of claims) {
    // The page is locked and was confirmed under the lock: an update that misses it rolls the whole change back.
    const rows = await tenant.query(RELEASE_CLAIM_SQL, [tenant.orgId, claim.id]);
    if (rows.length !== 1) throw new FoundationError('a locked, confirmed status page was not released');
    await audit.record({
      action: PAGE_RELEASED_ACTION,
      objectType: 'status_page',
      objectId: claim.id,
      before: { domain_verified_at: claim.domainVerifiedAt.toISOString() },
      after: { domain_verified_at: null, domain: claim.customDomain, domain_id: cause.domainId, reason: cause.reason },
    });
    released.push(claim.customDomain);
  }
  return released;
}
