import { can, validateMemberLeave } from '@dozor/core/config';
import type { CompanyMember } from './source';

export interface Actor {
  /** As the server sent it; an unknown or missing role has no rights. */
  readonly role: string;
  /** false: the member sees only some environments. */
  readonly unrestrictedScope: boolean;
}

/** The session knows only "every environment or not"; a limited member is a scope that names nothing, which @dozor/core denies for company-level actions. */
const subject = (actor: Actor) => ({ role: actor.role, envScope: actor.unrestrictedScope ? null : ([] as readonly string[]) });

/** Looking at the company card and its numbers: `view` of rbac.ts. A limited member gets nothing (Q-51, Q-58). */
export const canViewCompany = (actor: Actor): boolean => can(subject(actor), 'view');
/** Name, time zone (org.settings) and the AI switch (org.ai): owner and admin without an environment restriction. */
export const canEditCompany = (actor: Actor): boolean => can(subject(actor), 'org.settings') && can(subject(actor), 'org.ai');
/** The export of all data: owner only. */
export const canExport = (actor: Actor): boolean => can(subject(actor), 'org.export');
/** Leaving is for every member of a known role (Q-39 16), the limited ones too. Unknown role: nothing. */
export const canLeave = (actor: Actor): boolean => ['owner', 'admin', 'engineer', 'viewer'].includes(actor.role);
/** Only an owner can be the last owner, and only an owner (never limited) may read the member list to find out. */
export const mustCountOwners = (actor: Actor): boolean => actor.role === 'owner' && actor.unrestrictedScope;

export type LeaveVerdict = { readonly allowed: true } | { readonly allowed: false; readonly reason: 'lastOwner' | 'unknown' };

/** `members`: null while it is not known (owners wait for it: fail closed). */
export function leaveVerdict(actor: Actor, members: readonly CompanyMember[] | null): LeaveVerdict {
  if (!canLeave(actor)) return { allowed: false, reason: 'unknown' };
  if (!mustCountOwners(actor)) return { allowed: true };
  if (members === null) return { allowed: false, reason: 'unknown' };
  const owners = members.filter((m) => m.role === 'owner').length;
  const errors = validateMemberLeave({ role: actor.role, envScope: null }, owners);
  return errors.includes('last_owner') ? { allowed: false, reason: 'lastOwner' } : errors.length === 0 ? { allowed: true } : { allowed: false, reason: 'unknown' };
}

export const NAME_MAX = 120;
export type NameProblem = 'empty' | 'tooLong';
export function nameProblem(raw: string): NameProblem | null {
  const name = raw.trim();
  if (name === '') return 'empty';
  return name.length > NAME_MAX ? 'tooLong' : null;
}

export function isValidZone(zone: string): boolean {
  if (zone.trim() === '' || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
