import { tokenRights, type MemberRecord, type TokenSubject } from '@dozor/core/config';
import { Email } from '@dozor/contracts/common';
import { MAX_TEAMS, TeamsInput } from '@dozor/contracts/orgs';
import { hasRole, type Role } from '../../app/public';
import type { EnvScope, TeamInvite, TeamMember, TeamToken } from './source';

/** The four roles of BUSINESS_LOGIC 1, ascending. rules.test.ts keeps this list equal to the contract's. */
export const ROLE_ORDER: readonly Role[] = ['viewer', 'engineer', 'admin', 'owner'];

export function isKnownRole(role: string): role is Role {
  return (ROLE_ORDER as readonly string[]).includes(role);
}

export interface Actor {
  readonly userId: string;
  /** As the server sent it; an unknown or missing role has no rights. */
  readonly role: string;
  /** false: the member sees only some environments. */
  readonly unrestrictedScope: boolean;
}

/** Why an action is not allowed; the screen says it next to the disabled action (or leaves the action out when it never applies). */
export type Denial = 'role' | 'self' | 'unknownRole' | 'ownerOnly' | 'lastOwner' | 'ownerRole' | 'ownerScope';
export type Verdict = { readonly allowed: true } | { readonly allowed: false; readonly reason: Denial };

const ALLOWED: Verdict = { allowed: true };
const deny = (reason: Denial): Verdict => ({ allowed: false, reason });

/**
 * Members, roles, invites and API tokens are company-level (rbac.ts members.manage, roles.manage, tokens.manage): owner and admin,
 * and only without an environment restriction (Q-39 item 11). A limited admin is offered nothing. Deny by default.
 */
export function canManageTeam(actor: Actor): boolean {
  return hasRole(actor.role, 'admin') && actor.unrestrictedScope;
}

export function ownerCount(members: readonly TeamMember[]): number {
  return members.filter((m) => m.role === 'owner').length;
}

export interface MemberVerdicts {
  readonly changeRole: Verdict;
  readonly changeScope: Verdict;
  readonly remove: Verdict;
}

/**
 * What `actor` may do with `target` (validateMemberUpdate / validateMemberRemoval of @dozor/core). `members` is the whole list: the last
 * owner cannot be removed. An owner's role is never changed here (ownership moves by a transfer, not in this screen) and an owner is
 * never limited to some environments (owner_cannot_be_limited).
 */
export function memberVerdicts(actor: Actor, target: TeamMember, members: readonly TeamMember[]): MemberVerdicts {
  const denyAll = (reason: Denial): MemberVerdicts => ({ changeRole: deny(reason), changeScope: deny(reason), remove: deny(reason) });
  if (!canManageTeam(actor)) return denyAll('role');
  if (target.user_id === actor.userId) return denyAll('self');
  if (!isKnownRole(target.role)) return denyAll('unknownRole');
  if (target.role === 'owner' && actor.role !== 'owner') return denyAll('ownerOnly');
  const isOwner = target.role === 'owner';
  return {
    changeRole: isOwner ? deny('ownerRole') : ALLOWED,
    changeScope: isOwner ? deny('ownerScope') : ALLOWED,
    remove: isOwner && ownerCount(members) <= 1 ? deny('lastOwner') : ALLOWED,
  };
}

/** A row gets an actions menu unless the whole row is out of reach for a reason the screen need not explain (no right, self, unknown role). */
export function hasMenu(v: MemberVerdicts): boolean {
  const r = v.remove;
  return r.allowed || !(r.reason === 'role' || r.reason === 'self' || r.reason === 'unknownRole');
}

// ---- invites --------------------------------------------------------------------------------------------------------------

/** Pending: not accepted yet. Expired: the link of 7 days has run out. */
export function inviteState(invite: TeamInvite, now: number): 'accepted' | 'expired' | 'pending' {
  if (invite.accepted_at !== null) return 'accepted';
  return Date.parse(invite.expires_at) <= now ? 'expired' : 'pending';
}

export const EMAIL_MAX = 254;
export type EmailProblem = 'empty' | 'invalid' | 'duplicateMember' | 'duplicateInvite';

export function emailProblem(raw: string, members: readonly TeamMember[], invites: readonly TeamInvite[], now: number): EmailProblem | null {
  const email = raw.trim().toLowerCase();
  if (email === '') return 'empty';
  // the contract's own Email schema, so the form and the server agree on what an address is
  if (!Email.safeParse(email).success) return 'invalid';
  if (members.some((m) => m.email.toLowerCase() === email)) return 'duplicateMember';
  if (invites.some((i) => i.email.toLowerCase() === email && inviteState(i, now) === 'pending')) return 'duplicateInvite';
  return null;
}

// ---- teams of an invite (T-249) -----------------------------------------------------------------------------------------------

/** One team label: 1 to 80 characters, as `TeamsInput` of the contract and the CHECK of invites.teams. */
export const TEAM_MAX = 80;
export { MAX_TEAMS };
// The text field has no maxLength: a browser cuts pasted text there silently (a 21st team dropped, a label cut mid-word and saved
// so). Too many or too long labels are refused visibly by teamsProblem instead.
export type TeamsProblem = 'tooMany' | 'tooLong' | 'invalid';

/**
 * The teams typed into the invite form, separated by commas (the members table shows them so): each trimmed, empty ones dropped, repeats
 * collapsed with the first kept, as the server does (uniqueTeams of the orgs module). Teams are free labels (Q-62 9): a label with a
 * comma cannot be typed here.
 */
export function parseTeams(raw: string): string[] {
  return [...new Set(raw.split(',').map((team) => team.trim()).filter((team) => team !== ''))];
}

/** What is wrong with the teams before sending; the contract's own schema decides the rest, so the form and the server agree. */
export function teamsProblem(teams: readonly string[]): TeamsProblem | null {
  if (teams.length > MAX_TEAMS) return 'tooMany';
  if (teams.some((team) => team.length > TEAM_MAX)) return 'tooLong';
  return TeamsInput.safeParse(teams).success ? null : 'invalid';
}

// ---- tokens ---------------------------------------------------------------------------------------------------------------

/** Active: not revoked (the list holds only live ones) and not expired. */
export function tokenIsActive(token: TeamToken, now: number): boolean {
  return token.expires_at === null || Date.parse(token.expires_at) > now;
}

function subjectOf(token: TeamToken): TokenSubject {
  return { scopes: token.scopes, envScope: token.env_scope, expiresAt: token.expires_at === null ? null : Date.parse(token.expires_at) };
}

/** Does `after` cover less than `before`: a scope fewer, or fewer environments? (Both are TokenRights of @dozor/core.) */
function loses(before: ReturnType<typeof tokenRights>, after: ReturnType<typeof tokenRights>): boolean {
  if (before.scopes.some((s) => !after.scopes.includes(s))) return true;
  if (after.envScope === null) return false;
  return before.envScope === null || before.envScope.some((id) => !(after.envScope ?? []).includes(id));
}

/**
 * The tokens `userId` created that still work and would lose rights if the member were `after` instead of `before` (null: gone, which
 * leaves a token with no creator and no rights). A token has no more rights than its creator (Q-39 item 12, rbac.ts tokenRights), so the
 * warning compares tokenRights(before) with tokenRights(after) instead of guessing from the role.
 */
export function tokensAffected(userId: string, tokens: readonly TeamToken[], before: MemberRecord, after: MemberRecord | null, now: number): TeamToken[] {
  return tokens.filter((t) => {
    if (t.created_by !== userId || !tokenIsActive(t, now)) return false;
    const was = tokenRights(subjectOf(t), before);
    return was.scopes.length > 0 && loses(was, tokenRights(subjectOf(t), after));
  });
}

export function recordOf(member: TeamMember): MemberRecord {
  return { role: member.role, envScope: member.env_scope };
}

export const TOKEN_NAMES_SHOWN = 5;

/** Scopes are sets: order and duplicates do not make one "changed". `null` (all environments) differs from any list. */
export function sameScope(a: EnvScope, b: EnvScope): boolean {
  if (a === null || b === null) return a === b;
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((id) => right.has(id));
}
