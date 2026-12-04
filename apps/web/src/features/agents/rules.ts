import { can } from '@dozor/core/config';
import { subjectOf, type Actor } from '../../app/public';

export type { Actor };

/**
 * Agents are company-level (rbac.ts: `agents.manage`, admin, reach `company`; seeing them is `view`, also company-level, Q-51 and Q-57
 * keep a limited member out). A limited admin is offered nothing. Deny by default.
 */
export function canManageAgents(actor: Actor): boolean {
  return can(subjectOf(actor), 'agents.manage');
}

export function canViewAgents(actor: Actor): boolean {
  return can(subjectOf(actor), 'view');
}
