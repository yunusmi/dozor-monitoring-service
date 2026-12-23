import { can, validateMemberLeave } from '@dozor/core/config';
import type { CompanyMember, TransferFactor } from './source';

/** The factors that confirm a transfer (T-420), in the order of the choice. */
export const TRANSFER_FACTORS: readonly TransferFactor[] = ['password', 'code', 'backup_code'];

export type ProofProblem = 'empty' | 'codeFormat' | 'backupFormat';

/**
 * What is wrong with the typed factor before it is sent (the bounds of the contract): a password as typed (never trimmed, 1..256),
 * a TOTP code of 6 digits, a backup code of 6..32 characters (both trimmed).
 */
export function proofProblem(factor: TransferFactor, value: string): ProofProblem | null {
  if (factor === 'password') return value === '' || value.length > 256 ? 'empty' : null;
  const typed = value.trim();
  if (typed === '') return 'empty';
  if (factor === 'code') return /^\d{6}$/.test(typed) ? null : 'codeFormat';
  return typed.length >= 6 && typed.length <= 32 ? null : 'backupFormat';
}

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
/** The company-required second factor (T-382): owner only (org.mfa_policy); the others see it read-only. */
export const canRequireMfa = (actor: Actor): boolean => can(subject(actor), 'org.mfa_policy');
/** The export of all data: owner only. */
export const canExport = (actor: Actor): boolean => can(subject(actor), 'org.export');
/** Leaving is for every member of a known role (Q-39 16), the limited ones too. Unknown role: nothing. */
export const canLeave = (actor: Actor): boolean => ['owner', 'admin', 'engineer', 'viewer'].includes(actor.role);
/** Handing the company over (T-383): owner only (org.transfer_ownership). */
export const canTransferOwnership = (actor: Actor): boolean => can(subject(actor), 'org.transfer_ownership');

/**
 * Who may receive the ownership (T-383, the rule of the server): an admin of every environment who is not the owner. Empty unless the
 * member list itself says `userId` is the owner now (the session role may be old): fail closed. In the order of the list.
 */
export function transferCandidates(userId: string, members: readonly CompanyMember[] | null): readonly CompanyMember[] {
  if (members === null) return [];
  const me = members.find((m) => m.user_id === userId);
  if (me?.role !== 'owner') return [];
  return members.filter((m) => m.user_id !== userId && m.role === 'admin' && m.env_scope === null);
}

/** How a member is named in the choice: the name, else the address (both from the list). */
export const memberLabel = (m: CompanyMember): string => (m.name !== null && m.name.trim() !== '' ? `${m.name} (${m.email})` : m.email);

/** Only an owner can be the last owner, and only an owner (never limited) may read the member list to find out. */
export const mustCountOwners = (actor: Actor): boolean => actor.role === 'owner' && actor.unrestrictedScope;

export type LeaveVerdict = { readonly allowed: true } | { readonly allowed: false; readonly reason: 'lastOwner' | 'unknown' };

/**
 * `members`: null while it is not known (owners wait for it: fail closed). The owner's own role is the one the member list holds for
 * `userId`, not the one the session carried since sign-in: it may have changed. A user the list does not contain is refused.
 */
export function leaveVerdict(actor: Actor, userId: string, members: readonly CompanyMember[] | null): LeaveVerdict {
  if (!canLeave(actor)) return { allowed: false, reason: 'unknown' };
  if (!mustCountOwners(actor)) return { allowed: true };
  if (members === null) return { allowed: false, reason: 'unknown' };
  const me = members.find((m) => m.user_id === userId);
  if (me === undefined) return { allowed: false, reason: 'unknown' };
  const owners = members.filter((m) => m.role === 'owner').length;
  const errors = validateMemberLeave({ role: me.role, envScope: null }, owners);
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
