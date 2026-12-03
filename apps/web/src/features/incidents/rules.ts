import { hasRole } from '../../app/public';

/**
 * Which actions the screen OFFERS. This MIRRORS packages/core/src/incidents (fsm.ts: acknowledge, resolve; escalation.ts: escalate by a
 * person); the web app does not import core (app/public does not re-export it). The server decides again and stays the authority.
 *
 *   ack       triggered only. acknowledged is "already applied", resolved is an illegal transition.
 *   escalate  triggered only. A person escalating an ACKNOWLEDGED incident is the open question Q-40 (params.manualWhenAcknowledged):
 *             until it is decided the screen does not offer it (prototype 1 offers it only before the acknowledgement). Resolved: illegal.
 *   resolve   triggered or acknowledged. Resolving a resolved incident is "no change".
 *   note      any known status (a note on a resolved incident feeds the postmortem).
 *   statusPage not for a resolved incident (prototype 1); the contract itself has no such rule.
 *
 * Every action needs the engineer role or above (BUSINESS_LOGIC 1). An unknown role or an unknown status offers nothing (deny by default).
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

export function allowedActions(status: string, role: string | undefined): Allowed {
  const known = knownStatus(status);
  if (known === null || !canWriteIncidents(role)) return NOTHING;
  return {
    ack: known === 'triggered',
    escalate: known === 'triggered',
    resolve: known !== 'resolved',
    note: true,
    statusPage: known !== 'resolved',
  };
}

/** An incident that still needs attention: the rows the list highlights and the badge counts. */
export const isOpen = (status: string): boolean => status === 'triggered' || status === 'acknowledged';
