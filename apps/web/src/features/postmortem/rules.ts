import { hasRole } from '../../app/public';

/**
 * Who may do what with a postmortem (BUSINESS_LOGIC 1, `postmortems.manage`: engineer and above, reach "environments").
 * Reading is for any member. A member limited to some environments may write only when the incident's environment is in their own list.
 * An unknown role or an unknown status offers nothing (deny by default); the server decides again.
 */
export type KnownStatus = 'draft' | 'review' | 'published';

export function knownStatus(status: string): KnownStatus | null {
  return status === 'draft' || status === 'review' || status === 'published' ? status : null;
}

export interface ScopeFacts {
  readonly unrestrictedScope: boolean | undefined;
  readonly envInScope: boolean;
}

export const mayManage = (role: string | undefined, scope: ScopeFacts): boolean => hasRole(role, 'engineer') && (scope.unrestrictedScope === true || scope.envInScope);

/** The text can be edited while it is a draft or in review; a published postmortem is read-only (source.ts, assumption 3). */
export const isEditable = (status: string): boolean => status === 'draft' || status === 'review';

/** The next statuses the screen offers. */
export function transitions(status: string): readonly KnownStatus[] {
  switch (knownStatus(status)) {
    case 'draft': return ['review'];
    case 'review': return ['draft', 'published'];
    default: return [];
  }
}
