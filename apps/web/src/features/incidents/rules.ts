import { hasRole } from '../../app/public';

/**
 * Which actions the screen OFFERS. This MIRRORS packages/core/src/incidents (fsm.ts: acknowledge, resolve; escalation.ts: escalate by a
 * person); the web app does not import core (app/public does not re-export it). The server decides again and stays the authority.
 *
 *   ack       triggered only. acknowledged is "already applied", resolved is an illegal transition.
 *   escalate  triggered or acknowledged, at any time, also before the due time (Q-40, answered by the owner: an acknowledged incident may be
 *             escalated by hand). Resolved: illegal.
 *   resolve   triggered or acknowledged. Resolving a resolved incident is "no change".
 *   note      any known status (a note on a resolved incident feeds the postmortem).
 *   statusPage not for a resolved incident (prototype 1); the contract itself has no such rule.
 *
 * Every action needs the engineer role or above (BUSINESS_LOGIC 1). An unknown role or an unknown status offers nothing (deny by default).
 *
 * Scope (Q-39, Q-51). A member limited to some environments (`unrestrictedScope` not true) may act only on an incident whose environment is in their
 * own list; publishing to the status page (a company-level object that covers the service's OTHER environments too) needs an unrestricted member.
 * What the client cannot see (other environments of the service) is covered by the server's 403.
 */
export type KnownStatus = 'triggered' | 'acknowledged' | 'resolved';

export function knownStatus(status: string): KnownStatus | null {
  return status === 'triggered' || status === 'acknowledged' || status === 'resolved' ? status : null;
}

export interface Allowed {
  readonly ack: boolean;
  readonly escalate: boolean;
  readonly resolve: boolean;
  readonly note: boolean;
  readonly statusPage: boolean;
}

export const NOTHING: Allowed = { ack: false, escalate: false, resolve: false, note: false, statusPage: false };

export const canWriteIncidents = (role: string | undefined): boolean => hasRole(role, 'engineer');

export interface ScopeFacts {
  /** The server said `env_scope: null` (every environment). Anything else is limited. */
  readonly unrestrictedScope: boolean | undefined;
  /** The incident's environment is in the member's own list. */
  readonly envInScope: boolean;
}

export function allowedActions(status: string, role: string | undefined, scope: ScopeFacts): Allowed {
  const known = knownStatus(status);
  const unrestricted = scope.unrestrictedScope === true;
  if (known === null || !canWriteIncidents(role) || !(unrestricted || scope.envInScope)) return NOTHING;
  return {
    ack: known === 'triggered',
    escalate: known !== 'resolved',
    resolve: known !== 'resolved',
    note: true,
    statusPage: known !== 'resolved' && unrestricted,
  };
}

/** An incident that still needs attention: the rows the list highlights and the badge counts. */
export const isOpen = (status: string): boolean => status === 'triggered' || status === 'acknowledged';
