import { can, type Subject } from '@dozor/core/config';

/** Who is acting, as the rules need it. An unknown role stays a string: `can` denies it. */
export interface Actor {
  readonly role: string;
  /** false: the member sees only some environments. */
  readonly unrestrictedScope: boolean;
  /** The environments the member sees (the server applies env_scope to this list); only used when the scope is limited. */
  readonly environmentIds: readonly string[];
  /** Every environment of the company the actor knows about (for a limited member the same list: what they see). */
  readonly companyEnvironmentIds: readonly string[];
}

/** An unrestricted member is `null` (every environment); a limited one is the list of what they see, never "all". */
export function subjectOf(actor: Actor): Subject {
  return { role: actor.role, envScope: actor.unrestrictedScope ? null : actor.environmentIds };
}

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
