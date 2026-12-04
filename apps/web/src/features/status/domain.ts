import type { PageRow } from './source';

/** none: no domain saved; pending: saved, not confirmed yet; verified: confirmed; failed: the last check found no proof (this session only). */
export type DomainState = 'none' | 'pending' | 'verified' | 'failed';

export function domainState(page: Pick<PageRow, 'customDomain' | 'domainVerifiedAt'>, lastCheckFailed: boolean): DomainState {
  if (page.customDomain === null) return 'none';
  if (page.domainVerifiedAt !== null) return 'verified';
  return lastCheckFailed ? 'failed' : 'pending';
}
