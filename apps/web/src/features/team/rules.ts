import { hasRole, type Role } from '../../app/public';
import type { AssignableRole, TeamInvite, TeamMember, TeamToken } from './source';

/** The four roles of BUSINESS_LOGIC 1, ascending. rules.test.ts keeps this list equal to the contract's. */
export const ROLE_ORDER: readonly Role[] = ['viewer', 'engineer', 'admin', 'owner'];

export function isKnownRole(role: string): role is Role {
  return (ROLE_ORDER as readonly string[]).includes(role);
}

export interface Actor {
  readonly userId: string;
  /** As the server sent it; an unknown or missing role has no rights. */
  readonly role: string;
  /** false: the member sees only some environments, so must not widen anybody's scope (Q-39, Q-51). */
  readonly unrestrictedScope: boolean;
}

/** Why an action is not allowed; the screen says it next to the disabled action (or leaves the action out when it never applies). */
export type Denial = 'role' | 'self' | 'unknownRole' | 'ownerOnly' | 'lastOwner' | 'scope';
export type Verdict = { readonly allowed: true } | { readonly allowed: false; readonly reason: Denial };

const ALLOWED: Verdict = { allowed: true };
const deny = (reason: Denial): Verdict => ({ allowed: false, reason });

/** Members, roles, invites and API tokens are for the owner and the administrator (BUSINESS_LOGIC 1). Deny by default. */
export function canManageTeam(actor: Actor): boolean {
  return hasRole(actor.role, 'admin');
}

/** A company-wide scope ("all environments") may be granted only by a member who has it. */
export function mayGrantAllEnvironments(actor: Actor): boolean {
  return canManageTeam(actor) && actor.unrestrictedScope;
}

export function ownerCount(members: readonly TeamMember[]): number {
  return members.filter((m) => m.role === 'owner').length;
}

export interface MemberVerdicts {
  readonly changeRole: Verdict;
  readonly changeScope: Verdict;
  readonly remove: Verdict;
}

/** What `actor` may do with `target`. `members` is the whole list: the last owner cannot be demoted or removed. */
export function memberVerdicts(actor: Actor, target: TeamMember, members: readonly TeamMember[]): MemberVerdicts {
  const denyAll = (reason: Denial): MemberVerdicts => ({ changeRole: deny(reason), changeScope: deny(reason), remove: deny(reason) });
  if (!canManageTeam(actor)) return denyAll('role');
  if (target.user_id === actor.userId) return denyAll('self');
  if (!isKnownRole(target.role)) return denyAll('unknownRole');
  if (target.role === 'owner' && actor.role !== 'owner') return denyAll('ownerOnly');
  const lastOwner = target.role === 'owner' && ownerCount(members) <= 1;
  return {
    changeRole: lastOwner ? deny('lastOwner') : ALLOWED,
    changeScope: actor.unrestrictedScope ? ALLOWED : deny('scope'),
    remove: lastOwner ? deny('lastOwner') : ALLOWED,
  };
}

/** A row gets an actions menu unless the whole row is out of reach for a reason the screen need not explain (no right, self, unknown role). */
export function hasMenu(v: MemberVerdicts): boolean {
  const r = v.changeRole;
  return r.allowed || !(r.reason === 'role' || r.reason === 'self' || r.reason === 'unknownRole');
}

// ---- invites --------------------------------------------------------------------------------------------------------------

/** Pending: not accepted yet. Expired: the link of 7 days has run out. */
export function inviteState(invite: TeamInvite, now: number): 'accepted' | 'expired' | 'pending' {
  if (invite.accepted_at !== null) return 'accepted';
  return Date.parse(invite.expires_at) <= now ? 'expired' : 'pending';
}

/** A pragmatic address check (one @, a dotted domain, no spaces); the server validates again with the contract's Email. */
const EMAIL = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
export const EMAIL_MAX = 254;
export type EmailProblem = 'empty' | 'invalid' | 'duplicateMember' | 'duplicateInvite';

export function emailProblem(raw: string, members: readonly TeamMember[], invites: readonly TeamInvite[], now: number): EmailProblem | null {
  const email = raw.trim().toLowerCase();
  if (email === '') return 'empty';
  if (email.length > EMAIL_MAX || !EMAIL.test(email)) return 'invalid';
  if (members.some((m) => m.email.toLowerCase() === email)) return 'duplicateMember';
  if (invites.some((i) => i.email.toLowerCase() === email && inviteState(i, now) === 'pending')) return 'duplicateInvite';
  return null;
}

// ---- tokens ---------------------------------------------------------------------------------------------------------------

/** Active: not revoked (the list holds only live ones) and not expired. */
export function tokenIsActive(token: TeamToken, now: number): boolean {
  return token.expires_at === null || Date.parse(token.expires_at) > now;
}

/** The tokens a member created that still work. Demoting or removing the member does not revoke them (assumption, source.ts 4). */
export function tokensOf(userId: string, tokens: readonly TeamToken[], now: number): TeamToken[] {
  return tokens.filter((t) => t.created_by === userId && tokenIsActive(t, now));
}

/** Does moving a member to `next` need the token warning? Tokens are an administrator's tool, so going below admin does. */
export function demotionNeedsTokenCheck(current: string, next: AssignableRole): boolean {
  return hasRole(current, 'admin') && !hasRole(next, 'admin');
}

export const TOKEN_NAMES_SHOWN = 5;
