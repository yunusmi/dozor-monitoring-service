// Roles, actions and access (BUSINESS_LOGIC 1, API tokens T2). Deny by default: an action that is not in the
// matrix, a role that is not known, or a scope that cannot be proven all give "no".

export const ROLES = ['owner', 'admin', 'engineer', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

const RANK: Readonly<Record<Role, number>> = { viewer: 0, engineer: 1, admin: 2, owner: 3 };

interface ActionSpec {
  /** The lowest role that may do it (the matrix is cumulative: every row is a superset of the one below). */
  readonly minRole: Role;
  /** True when the action happens inside one environment and is limited by env_scope. */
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

export function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

function isAction(value: string): value is Action {
  return Object.hasOwn(MATRIX, value);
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

export interface AccessContext {
  /** Environment the action happens in. */
  readonly envId?: string;
}

function inScope(scope: EnvScope, envId: string): boolean {
  return scope === null || scope.includes(envId);
}

/**
 * Role x action with env_scope.
 * - Org-level actions (members, secrets, tokens, deleting the company, ...) are denied to a limited scope:
 *   they cannot be bounded to environments, so a limited member never gets them.
 * - Environment actions need the environment in `ctx`; without it a limited subject is denied.
 *   `view` without an environment is allowed: the caller narrows the list with `visibleEnvironmentIds`.
 */
export function can(subject: Subject, action: string, ctx: AccessContext = {}): boolean {
  if (!isRole(subject.role) || !isAction(action)) return false;
  const spec: ActionSpec = MATRIX[action];
  if (RANK[subject.role] < RANK[spec.minRole]) return false;
  if (subject.envScope === null) return true;
  if (!spec.envBound) return false;
  if (ctx.envId === undefined) return action === 'view';
  return inScope(subject.envScope, ctx.envId);
}

/** Environments the subject may see (only when it may view at all). */
export function visibleEnvironmentIds(subject: Subject, allEnvIds: readonly string[]): readonly string[] {
  if (!can(subject, 'view')) return [];
  return subject.envScope === null ? allEnvIds : allEnvIds.filter((id) => inScope(subject.envScope, id));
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

// A token cannot carry a scope its creator's role could not use itself.
const SCOPE_MIN_ROLE: Readonly<Record<TokenScope, Role>> = {
  'deploys:write': 'engineer',
  'incidents:read': 'viewer',
  'incidents:write': 'engineer',
  'services:write': 'engineer',
  'checks:write': 'engineer',
  'heartbeat:write': 'engineer',
  'metrics:read': 'viewer',
};

export function isTokenScope(value: string): value is TokenScope {
  return (TOKEN_SCOPES as readonly string[]).includes(value);
}

export interface TokenSubject {
  readonly scopes: readonly string[];
  readonly envScope: EnvScope;
  /** Epoch milliseconds; null = never expires. */
  readonly expiresAt: number | null;
}

/** Scope check for a token request. `now` is epoch milliseconds. A token without the scope is denied, writes do not imply reads. */
export function tokenCan(token: TokenSubject, scope: string, now: number, ctx: AccessContext = {}): boolean {
  if (!isTokenScope(scope)) return false;
  if (token.expiresAt !== null && now >= token.expiresAt) return false;
  if (!token.scopes.includes(scope)) return false;
  if (token.envScope === null) return true;
  return ctx.envId !== undefined && inScope(token.envScope, ctx.envId);
}

export type TokenGrantError =
  | { readonly code: 'not_allowed' }
  | { readonly code: 'unknown_scope'; readonly scope: string }
  | { readonly code: 'scope_above_role'; readonly scope: TokenScope }
  | { readonly code: 'no_scopes' };

/** Whether `creator` may issue a token with these scopes (org-level action: only an unlimited admin or owner). */
export function validateTokenGrant(creator: Subject, scopes: readonly string[]): readonly TokenGrantError[] {
  if (!can(creator, 'tokens.manage')) return [{ code: 'not_allowed' }];
  const errors: TokenGrantError[] = [];
  if (scopes.length === 0) errors.push({ code: 'no_scopes' });
  for (const s of scopes) {
    if (!isTokenScope(s)) errors.push({ code: 'unknown_scope', scope: s });
    else if (!isRole(creator.role) || RANK[creator.role] < RANK[SCOPE_MIN_ROLE[s]]) {
      errors.push({ code: 'scope_above_role', scope: s });
    }
  }
  return errors;
}

// ---- Invites ----

export const INVITE_ROLES = ['admin', 'engineer', 'viewer'] as const;
export type InviteRole = (typeof INVITE_ROLES)[number];
export const INVITE_TTL_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export function isInviteRole(value: string): value is InviteRole {
  return (INVITE_ROLES as readonly string[]).includes(value);
}

export function inviteExpiresAt(createdAt: number): number {
  return createdAt + INVITE_TTL_DAYS * DAY_MS;
}

export interface InviteState {
  readonly expiresAt: number;
  readonly acceptedAt: number | null;
}

export type InviteStatus = 'valid' | 'expired' | 'accepted';

/** A link works once and until `expiresAt` (exclusive). */
export function inviteStatus(invite: InviteState, now: number): InviteStatus {
  if (invite.acceptedAt !== null) return 'accepted';
  return now < invite.expiresAt ? 'valid' : 'expired';
}

export type InviteError = 'invite_not_allowed' | 'invite_role_invalid' | 'invite_env_scope_empty';

/** Who may invite and with what. The invited address is not editable on acceptance (it comes from the invite). */
export function validateInvite(inviter: Subject, role: string, envScope: EnvScope): readonly InviteError[] {
  if (!can(inviter, 'members.manage')) return ['invite_not_allowed'];
  const errors: InviteError[] = [];
  if (!isInviteRole(role)) errors.push('invite_role_invalid');
  if (envScope !== null && envScope.length === 0) errors.push('invite_env_scope_empty');
  return errors;
}
