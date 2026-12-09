import { ApiError, hasRole, useSession } from '../../app/public';

export type SaveProblem =
  | { kind: 'forbidden' }
  /** The outcome is not known (no answer, 5xx, 408, an unreadable 2xx): the change may already be saved. Never say "not accepted". */
  | { kind: 'unknown' }
  | { kind: 'other' };

const FORBIDDEN_CODES: readonly string[] = ['forbidden', 'env_scope_denied', 'insufficient_scope'];

/** What a failed write means. The code decides, never the message text; a 4xx is not retried by this client. */
export function readSaveProblem(error: unknown): SaveProblem {
  if (error instanceof ApiError) {
    if (FORBIDDEN_CODES.includes(error.code) || error.status === 403) return { kind: 'forbidden' };
    if (error.mayHaveBeenApplied || error.status >= 500 || error.status === 408) return { kind: 'unknown' };
    return { kind: 'other' };
  }
  return { kind: 'unknown' };
}

/** A failed READ that is a refusal (403 or one of the refusal codes): the screen says "no access", and a retry would not help. */
export function isForbidden(error: unknown): boolean {
  return error instanceof ApiError && (FORBIDDEN_CODES.includes(error.code) || error.status === 403);
}

export interface Rights {
  readonly canEdit: boolean;
}

/**
 * Deny by default: an unknown role or a limited (or unknown) scope gets nothing; these are company-level settings (Q-51).
 * `minRole` follows the PUT endpoint of the screen (alert rules: engineer; the others: admin, provisional Q-54).
 */
export function useRights(minRole: 'engineer' | 'admin'): Rights {
  const { company } = useSession();
  return { canEdit: company != null && company.unrestrictedScope && hasRole(company.role, minRole) };
}
