// Roles, actions and access (BUSINESS_LOGIC 1, API tokens T2). Deny by default: an action that is not in the
// matrix, a role that is not known, a malformed scope, or an environment that cannot be proven all give "no".
// Open question Q-39 (org-wide objects for limited scopes, token lifetime versus its creator): both are
// parameters or denials here, nothing is decided.

export const ROLES = ['owner', 'admin', 'engineer', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

const RANK: Readonly<Record<Role, number>> = { viewer: 0, engineer: 1, admin: 2, owner: 3 };

interface ActionSpec {
  /** The lowest role that may do it (the matrix is cumulative: every row is a superset of the one below). */
  readonly minRole: Role;
  /** True when the action happens inside environments and is limited by env_scope. */
  readonly envBound: boolean;
}

// One entry per row-cell of the matrix in BUSINESS_LOGIC 1.
const MATRIX = {
  'org.delete': { minRole: 'owner', envBound: false },
  'org.transfer_ownership': { minRole: 'owner', envBound: false },
  'members.manage': { minRole: 'admin', envBound: false },
  'roles.manage': { minRole: 'admin', envBound: false },
  'secrets.manage': { minRole: 'admin', envBound: false },
  'integrations.manage': { minRole: 'admin', envBound: false },
  'tokens.manage': { minRole: 'admin', envBound: false },
  'services.manage': { minRole: 'engineer', envBound: true },
  'checks.manage': { minRole: 'engineer', envBound: true },
  'rules.manage': { minRole: 'engineer', envBound: true },
  'schedules.manage': { minRole: 'engineer', envBound: true },
  'policies.manage': { minRole: 'engineer', envBound: true },
  'incidents.ack': { minRole: 'engineer', envBound: true },
  'incidents.escalate': { minRole: 'engineer', envBound: true },
  'incidents.resolve': { minRole: 'engineer', envBound: true },
  'incidents.note': { minRole: 'engineer', envBound: true },
  'status_page.manage': { minRole: 'engineer', envBound: true },
  view: { minRole: 'viewer', envBound: true },
} as const satisfies Record<string, ActionSpec>;

export type Action = keyof typeof MATRIX;

export const ACTIONS: readonly Action[] = Object.keys(MATRIX) as Action[];

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

function isAction(value: unknown): value is Action {
  return typeof value === 'string' && Object.hasOwn(MATRIX, value);
}

/**
 * Environment limit of a member or a token. `null` = all environments; a list = only those ids;
 * an empty list = none (it never widens to "all").
 */
export type EnvScope = readonly string[] | null;

export interface Subject {
  readonly role: string;
  readonly envScope: EnvScope;
}

/**
 * Every environment the object of the action touches. A list needs all of them inside a limited scope.
 * `'all'` is for org-wide objects (policies, schedules, status pages, services and checks without `env_ids`):
 * a limited subject never gets them until Q-39 is answered. An empty or missing list is never enough.
 */
export interface AccessContext {
  readonly envIds?: readonly string[] | 'all';
}

function isIdList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((x) => typeof x === 'string' && x !== '');
}

/** `'invalid'` for anything that is not null or a list of ids: such a subject is denied everything. */
function readScope(scope: unknown): EnvScope | 'invalid' {
  if (scope === null) return null;
  return isIdList(scope) ? scope : 'invalid';
}

function envsInScope(scope: readonly string[], envIds: unknown): boolean {
  if (!isIdList(envIds) || envIds.length === 0) return false;
  return envIds.every((id) => scope.includes(id));
}

/** Role x action x environments. Org-level actions are never given to a limited scope. */
export function can(subject: Subject, action: string, ctx: AccessContext = {}): boolean {
  if (!isRole(subject.role) || !isAction(action)) return false;
  const spec: ActionSpec = MATRIX[action];
  if (RANK[subject.role] < RANK[spec.minRole]) return false;
  const scope = readScope(subject.envScope);
  if (scope === 'invalid') return false;
  if (scope === null) return true;
  // An owner is never limited: such a record is corrupt and gets nothing.
  if (subject.role === 'owner') return false;
  if (!spec.envBound) return false;
  return envsInScope(scope, ctx.envIds);
}

/** The environments a list screen may show (the list is a separate question from "may open this object"). */
export function visibleEnvironmentIds(subject: Subject, allEnvIds: readonly string[]): readonly string[] {
  if (!isRole(subject.role)) return [];
  const scope = readScope(subject.envScope);
  if (scope === 'invalid') return [];
  if (scope === null) return allEnvIds;
  if (subject.role === 'owner') return [];
  return allEnvIds.filter((id) => scope.includes(id));
}

// ---- API tokens (T2) ----

export const TOKEN_SCOPES = [
  'deploys:write',
  'incidents:read',
  'incidents:write',
  'services:write',
  'checks:write',
  'heartbeat:write',
  'metrics:read',
] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];

// The role a person needs to use the same right themselves.
const SCOPE_MIN_ROLE: Readonly<Record<TokenScope, Role>> = {
  'deploys:write': 'engineer',
  'incidents:read': 'viewer',
  'incidents:write': 'engineer',
  'services:write': 'engineer',
  'checks:write': 'engineer',
  'heartbeat:write': 'engineer',
  'metrics:read': 'viewer',
};

export function isTokenScope(value: unknown): value is TokenScope {
  return typeof value === 'string' && (TOKEN_SCOPES as readonly string[]).includes(value);
}

export interface TokenSubject {
  readonly scopes: readonly string[];
  readonly envScope: EnvScope;
  /** Epoch milliseconds; null = never expires. */
  readonly expiresAt: number | null;
}

/** Q-39: does a token keep working after its creator lost rights? Asked of the caller, no default. */
export interface TokenCreatorPolicy {
  readonly outlivesCreatorRights: boolean;
  /** The creator's current role; null when the creator is gone. */
  readonly creatorRole: string | null;
}

/**
 * Scope check for a token request. `now` is epoch milliseconds and must be finite.
 * A token without the scope is denied (writes do not imply reads); the same for a malformed token.
 */
export function tokenCan(token: TokenSubject, scope: string, now: number, ctx: AccessContext, policy: TokenCreatorPolicy): boolean {
  if (!isTokenScope(scope) || !Number.isFinite(now)) return false;
  const exp: unknown = token.expiresAt;
  if (exp !== null && (typeof exp !== 'number' || !Number.isFinite(exp) || now >= exp)) return false;
  if (!Array.isArray(token.scopes) || !token.scopes.includes(scope)) return false;
  if (!policy.outlivesCreatorRights) {
    if (!isRole(policy.creatorRole) || RANK[policy.creatorRole] < RANK[SCOPE_MIN_ROLE[scope]]) return false;
  }
  const envScope = readScope(token.envScope);
  if (envScope === 'invalid') return false;
  if (envScope === null) return true;
  return envsInScope(envScope, ctx.envIds);
}

export type TokenGrantError =
  | { readonly code: 'not_allowed' }
  | { readonly code: 'no_scopes' }
  | { readonly code: 'unknown_scope'; readonly scope: string }
  | { readonly code: 'scope_above_role'; readonly scope: TokenScope }
  | { readonly code: 'env_scope_invalid' }
  | { readonly code: 'env_scope_empty' }
  | { readonly code: 'expiry_invalid' }
  | { readonly code: 'expiry_in_past' };

/**
 * Whether `creator` may issue this token. Creating tokens is org-level, so only an unlimited admin or owner may.
 * `expiresAt` is epoch milliseconds or null (no expiry); `now` must be finite.
 */
export function validateTokenGrant(
  creator: Subject,
  scopes: readonly string[],
  envScope: EnvScope,
  expiresAt: number | null,
  now: number,
): readonly TokenGrantError[] {
  if (!can(creator, 'tokens.manage')) return [{ code: 'not_allowed' }];
  const errors: TokenGrantError[] = [];
  if (!Array.isArray(scopes) || scopes.length === 0) errors.push({ code: 'no_scopes' });
  else {
    for (const s of new Set<unknown>(scopes)) {
      if (!isTokenScope(s)) errors.push({ code: 'unknown_scope', scope: String(s) });
      else if (!isRole(creator.role) || RANK[creator.role] < RANK[SCOPE_MIN_ROLE[s]]) {
        errors.push({ code: 'scope_above_role', scope: s });
      }
    }
  }
  const scope = readScope(envScope);
  if (scope === 'invalid') errors.push({ code: 'env_scope_invalid' });
  else if (scope !== null && scope.length === 0) errors.push({ code: 'env_scope_empty' });
  const exp: unknown = expiresAt;
  if (exp !== null && (typeof exp !== 'number' || !Number.isFinite(exp))) errors.push({ code: 'expiry_invalid' });
  else if (typeof exp === 'number' && Number.isFinite(now) && exp <= now) errors.push({ code: 'expiry_in_past' });
  return errors;
}

// ---- Invites ----

export const INVITE_ROLES = ['admin', 'engineer', 'viewer'] as const;
export type InviteRole = (typeof INVITE_ROLES)[number];
export const INVITE_TTL_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export function isInviteRole(value: unknown): value is InviteRole {
  return typeof value === 'string' && (INVITE_ROLES as readonly string[]).includes(value);
}

export function inviteExpiresAt(createdAt: number): number {
  if (!Number.isFinite(createdAt)) throw new RangeError('createdAt must be a finite number');
  return createdAt + INVITE_TTL_DAYS * DAY_MS;
}

export interface InviteState {
  readonly expiresAt: number;
  readonly acceptedAt: number | null;
}

export type InviteStatus = 'valid' | 'expired' | 'accepted';

/** A link works once and until `expiresAt` (exclusive). A malformed time counts as expired. */
export function inviteStatus(invite: InviteState, now: number): InviteStatus {
  if (invite.acceptedAt !== null) return 'accepted';
  if (!Number.isFinite(now) || !Number.isFinite(invite.expiresAt)) return 'expired';
  return now < invite.expiresAt ? 'valid' : 'expired';
}

// ---- Member changes (the actor and the target matter, not only the actor's role) ----

export interface MemberRecord {
  readonly role: string;
  readonly envScope: EnvScope;
}

export type MemberChangeError =
  | 'not_allowed'
  | 'target_is_owner'
  | 'role_invalid'
  | 'owner_via_transfer_only'
  | 'last_owner'
  | 'env_scope_invalid'
  | 'env_scope_empty'
  | 'owner_cannot_be_limited'
  | 'already_member'
  | 'transfer_to_self'
  | 'transfer_target_limited';

function scopeErrors(role: string, envScope: unknown): MemberChangeError[] {
  const scope = readScope(envScope);
  if (scope === 'invalid') return ['env_scope_invalid'];
  if (scope === null) return [];
  const errors: MemberChangeError[] = [];
  if (scope.length === 0) errors.push('env_scope_empty');
  if (role === 'owner') errors.push('owner_cannot_be_limited');
  return errors;
}

/**
 * Changing a member's role and environments. Only an owner touches an owner; nobody becomes an owner this way
 * (that is a transfer); the last owner keeps the role. `ownerCount` is the number of owners now.
 */
export function validateMemberUpdate(actor: Subject, target: MemberRecord, newRole: string, newEnvScope: EnvScope, ownerCount: number): readonly MemberChangeError[] {
  if (!can(actor, 'roles.manage')) return ['not_allowed'];
  const errors: MemberChangeError[] = [];
  if (target.role === 'owner' && actor.role !== 'owner') errors.push('target_is_owner');
  if (!isRole(newRole)) errors.push('role_invalid');
  else if (newRole === 'owner' && target.role !== 'owner') errors.push('owner_via_transfer_only');
  if (target.role === 'owner' && newRole !== 'owner' && ownerCount <= 1) errors.push('last_owner');
  errors.push(...scopeErrors(newRole, newEnvScope));
  return errors;
}

/** Removing a member (or a member leaving). */
export function validateMemberRemoval(actor: Subject, target: MemberRecord, ownerCount: number): readonly MemberChangeError[] {
  if (!can(actor, 'members.manage')) return ['not_allowed'];
  const errors: MemberChangeError[] = [];
  if (target.role === 'owner') {
    if (actor.role !== 'owner') errors.push('target_is_owner');
    if (ownerCount <= 1) errors.push('last_owner');
  }
  return errors;
}

/** Handing the ownership to another member. The target must not have a limited scope (an owner is never limited). */
export function validateOwnershipTransfer(actor: Subject, target: MemberRecord, targetIsActor: boolean): readonly MemberChangeError[] {
  if (!can(actor, 'org.transfer_ownership')) return ['not_allowed'];
  const errors: MemberChangeError[] = [];
  if (targetIsActor) errors.push('transfer_to_self');
  if (!isRole(target.role)) errors.push('role_invalid');
  if (target.envScope !== null) errors.push('transfer_target_limited');
  return errors;
}

/**
 * Who may invite and with what. The invited address is not editable on acceptance (it comes from the invite).
 * `existingMemberRole` is the role of a member that already has this email, or null.
 */
export function validateInvite(inviter: Subject, role: string, envScope: EnvScope, existingMemberRole: string | null): readonly MemberChangeError[] {
  if (!can(inviter, 'members.manage')) return ['not_allowed'];
  const errors: MemberChangeError[] = [];
  if (existingMemberRole !== null) errors.push('already_member');
  if (!isInviteRole(role)) errors.push('role_invalid');
  errors.push(...scopeErrors(role, envScope));
  return errors;
}
