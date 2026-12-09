// Rights of a route. The role a route needs is DERIVED from the action of core/config (the matrix of BUSINESS_LOGIC 1), never kept
// a second time: a route names its action, the role comes from `can`, and the start refuses a route whose descriptor says another role.
// fieldRoles of a descriptor are checked here at start (every field exists in the body, every role is known) and enforced per request.
import { ACTIONS, type Action, actionReach, can, ROLES, type Role, visibleEnvironmentIds } from '@dozor/core/config';
import type { Endpoint, MinRole } from '@dozor/contracts/common';
import type { z } from 'zod';
import type { Principal } from './auth.ts';
import { ApiError, FoundationError } from './errors.ts';

const RANK: Readonly<Record<Role, number>> = { viewer: 0, engineer: 1, admin: 2, owner: 3 };

export function isAction(value: unknown): value is Action {
  return typeof value === 'string' && (ACTIONS as readonly string[]).includes(value);
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** The lowest role core allows the action to (an unlimited member); null for an action nobody may do. */
export function roleOfAction(action: Action): Role | null {
  const ascending = [...ROLES].sort((a, b) => RANK[a] - RANK[b]);
  return ascending.find((role) => can({ role, envScope: null }, action)) ?? null;
}

export function roleAtLeast(role: Role, needed: Role): boolean {
  return RANK[role] >= RANK[needed];
}

export class RouteDefinitionError extends Error {
  override readonly name = 'RouteDefinitionError';
}

/** The keys a body schema can carry at its top level, or null when it is not an object (or a union of objects). */
export function bodyKeys(schema: z.ZodType): ReadonlySet<string> | null {
  const def = schema._zod.def;
  const child = (key: string): z.ZodType => Reflect.get(def, key) as z.ZodType;
  switch (def.type) {
    case 'object':
      return new Set(Object.keys((schema as z.ZodObject).shape));
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'readonly':
    case 'nonoptional':
    case 'catch':
      return bodyKeys(child('innerType'));
    case 'pipe':
      return bodyKeys(child('in'));
    case 'union': {
      const keys = new Set<string>();
      for (const option of Reflect.get(def, 'options') as readonly z.ZodType[]) {
        const inner = bodyKeys(option);
        if (inner === null) return null;
        for (const key of inner) keys.add(key);
      }
      return keys;
    }
    default:
      return null;
  }
}

/** The only ways of signing in of a `minRole: 'user'` route: a person signed in to the account. */
const ACCOUNT_AUTH: ReadonlySet<string> = new Set(['session', 'bearer']);

/**
 * The ways of signing in agree with the role: a session or bearer route needs a role (minRole null would let any account through),
 * and `minRole: 'user'` (an account without a company) is for a session or bearer only: never an API token, an agent, a path token or
 * an action token (each of those is bound to one company, and the pipeline would run it in that company instead of the account).
 */
export function checkAuthRoles(endpoint: Endpoint): void {
  const kinds = new Set(endpoint.auth.map((method) => method.kind));
  const where = `endpoint ${endpoint.id}`;
  if (endpoint.minRole === null && (kinds.has('session') || kinds.has('bearer'))) throw new RouteDefinitionError(`${where}: a session or bearer route needs a minRole`);
  if (endpoint.minRole === 'user') {
    if (kinds.has('api_token')) throw new RouteDefinitionError(`${where}: minRole user is not for API tokens`);
    const other = [...kinds].find((kind) => !ACCOUNT_AUTH.has(kind));
    if (other !== undefined) throw new RouteDefinitionError(`${where}: minRole user is for session and bearer only, not ${other}`);
    if (kinds.size === 0) throw new RouteDefinitionError(`${where}: minRole user needs session or bearer`);
  }
}

/**
 * Start-up check of one route: the action and the descriptor agree, fieldRoles are well formed. Throws RouteDefinitionError.
 * - minRole null (public, agent, token in the path or an action token only): no action.
 * - minRole `user` (a signed-in person, no company): no action, no fieldRoles.
 * - minRole a role: an action of core whose derived role is exactly that role.
 * - an object-scoped action (reach `objects` of core: `services.view`, `checks.view`, `incidents.view`) opens the route to members
 *   limited to some environments, so it is for viewer-level reading only: a GET that writes no audit and takes no Idempotency-Key.
 */
export function checkRouteAccess(endpoint: Endpoint, action: Action | null): void {
  const where = `endpoint ${endpoint.id}`;
  const minRole: MinRole | null = endpoint.minRole;
  checkAuthRoles(endpoint);
  if (minRole === null || minRole === 'user') {
    if (action !== null) throw new RouteDefinitionError(`${where}: minRole ${String(minRole)} takes no action (got ${action})`);
  } else {
    if (!isRole(minRole)) throw new RouteDefinitionError(`${where}: unknown minRole`);
    if (action === null) throw new RouteDefinitionError(`${where}: minRole ${minRole} needs an action of core/config`);
    if (!isAction(action)) throw new RouteDefinitionError(`${where}: unknown action`);
    const derived = roleOfAction(action);
    if (derived !== minRole) {
      throw new RouteDefinitionError(`${where}: action ${action} gives role ${String(derived)}, the descriptor says ${minRole}`);
    }
    checkObjectScoped(endpoint, action, derived);
  }
  checkFieldRoles(endpoint);
}

/** Whether the action is object-scoped: a limited member may call the route and the handler filters every object (objectView). */
export function isObjectScoped(action: Action | null): boolean {
  return action !== null && actionReach(action) === 'objects';
}

function checkObjectScoped(endpoint: Endpoint, action: Action, derived: Role): void {
  if (!isObjectScoped(action)) return;
  const where = `endpoint ${endpoint.id}`;
  if (derived !== 'viewer') throw new RouteDefinitionError(`${where}: the object-scoped action ${action} is not viewer-level`);
  // Fail closed: a descriptor that does not say `false` (a hand-built one without the fields) is not a reading route.
  if (endpoint.method !== 'GET' || endpoint.audited !== false || endpoint.idempotent !== false) {
    throw new RouteDefinitionError(`${where}: the object-scoped action ${action} is for reading routes only (GET, not audited, no Idempotency-Key)`);
  }
}

/** fieldRoles: every field is a top-level key of the body, every role is a role of a company and higher than the endpoint's. */
export function checkFieldRoles(endpoint: Endpoint): void {
  const entries = Object.entries(endpoint.fieldRoles);
  if (entries.length === 0) return;
  const where = `endpoint ${endpoint.id}`;
  if (!isRole(endpoint.minRole)) throw new RouteDefinitionError(`${where}: fieldRoles need a company role as minRole`);
  const keys = bodyKeys(endpoint.body);
  if (keys === null) throw new RouteDefinitionError(`${where}: fieldRoles need an object body`);
  for (const [field, role] of entries) {
    if (!keys.has(field)) throw new RouteDefinitionError(`${where}: fieldRoles names ${field}, which is not a field of the body`);
    if (!isRole(role)) throw new RouteDefinitionError(`${where}: fieldRoles gives ${field} the unknown role ${String(role)}`);
    if (!(RANK[role] > RANK[endpoint.minRole])) throw new RouteDefinitionError(`${where}: fieldRoles ${field} is not above the role of the endpoint`);
  }
}

/** A member of the company as the checks see it. `envScope` null: every environment. */
export interface MemberRights {
  readonly role: Role;
  readonly envScope: readonly string[] | null;
}

/**
 * Whether a member limited to some environments needs the live environments of the company for the action: `shown` and `objects`
 * (one of them must still be there), and `environments` (an action only through environments that are there and not archived, T-238).
 */
export function needsCompanyEnvs(member: MemberRights, action: Action | null): boolean {
  if (member.envScope === null || action === null) return false;
  const reach = actionReach(action);
  return reach === 'shown' || reach === 'objects' || reach === 'environments';
}

/** The ids of a scope that are live environments of the company; a malformed scope gives none (core refuses it anyway). */
function liveOf(scope: unknown, companyEnvIds: readonly string[]): readonly string[] {
  if (!Array.isArray(scope)) return [];
  const live = new Set(companyEnvIds);
  const list: readonly unknown[] = scope;
  const out: string[] = [];
  // A plain loop: `filter` skips the holes of a sparse array.
  for (let i = 0; i < list.length; i++) {
    const id = list[i];
    if (typeof id === 'string' && live.has(id)) out.push(id);
  }
  return out;
}

/**
 * The central check of a member against the action of the route: the role (derived from core), and a company-wide action is never
 * given to a member limited to some environments. Whether a limited member may touch a given object (environments, objectView,
 * canChange) is decided by the handler, which knows the object.
 * A limited member passes for an action of its environments (`environments`), for looking at a company-wide object (`shown`) and
 * for an object-scoped route (`objects`: lists and pages of services, checks and incidents, filtered per object by the handler).
 * `shown`, `objects` and `environments` need one of the member's environments to still exist and not be archived (Q-65: an archived
 * environment grants nothing): `companyEnvIds` are the live environments of the company, which the pipeline reads in the transaction
 * of the request for exactly those (`needsCompanyEnvs`, archived ones left out in SQL). Without them (a caller that has none) the
 * member's own scope stands in: an empty or malformed scope and a limited owner are still refused here, a scope whose environments are
 * all gone or archived only by `viewScope` and the handler.
 */
export function checkMember(member: MemberRights, action: Action, companyEnvIds?: readonly string[]): void {
  if (!can({ role: member.role, envScope: null }, action)) throw new ApiError('forbidden', 'your role does not allow this');
  if (member.envScope === null) return;
  // core with the REAL scope: a malformed scope, a limited owner (a corrupt record) and a company-wide action are all refused there.
  // The member's live environments stand in for the object, which only the handler knows: the question here is "could this member do
  // the action on anything", the handler asks again for the real object (canChange, objectView). A scope that names only gone or
  // archived environments leaves an empty list, which core refuses (never every environment).
  const scope = member.envScope;
  const live = companyEnvIds === undefined ? scope : liveOf(scope, companyEnvIds);
  const allowed = can({ role: member.role, envScope: scope }, action, { envIds: live, companyEnvIds: companyEnvIds ?? scope });
  if (!allowed || actionReach(action) === 'company') {
    throw new ApiError('env_scope_denied', 'not allowed with access limited to some environments');
  }
}

// The callers whose handler asked `viewScope` / `tokenViewScope` (the member or the token principal of the request, one object per
// request). The pipeline refuses the answer of a `shown` or `objects` route for a limited caller whose handler did not.
const viewScoped = new WeakSet<object>();

/** For the pipeline: whether the handler asked `viewScope` (member) or `tokenViewScope` (token principal) for this caller. */
export function wasViewScoped(caller: object): boolean {
  return viewScoped.has(caller);
}

function viewingReach(action: Action, helper: string): void {
  const reach = actionReach(action);
  if (reach !== 'shown' && reach !== 'objects') throw new FoundationError(`${helper} is for viewing routes, not for ${action}`);
}

/**
 * For the handler of a `shown` or `objects` route (`ctx.action`) of a member (`ctx.member`): the environments whose data it may show,
 * from `companyEnvIds`, the existing environments of the company read in the transaction of the request. null for an unlimited
 * member (every environment, no filter); else the member's environments that still exist, never empty: core `can` with the real
 * environments runs here, and a limited member none of whose environments exists any more gets `env_scope_denied`.
 * A list filters its rows by the result; a single object goes through `objectView` of core with the same `companyEnvIds` and is a
 * 404 (`not_found`, as if it did not exist) when it is not visible, never a 403. An API token is not a member: `tokenViewScope` and
 * `tokenObjectView`.
 * Pass `ctx.member` itself: the pipeline checks that the handler of such a route asked this for a limited member (else 500 and
 * rollback), on a single object page too.
 */
export function viewScope(member: MemberRights, action: Action, companyEnvIds: readonly string[]): readonly string[] | null {
  viewingReach(action, 'viewScope');
  if (!can({ role: member.role, envScope: null }, action)) throw new ApiError('forbidden', 'your role does not allow this');
  if (member.envScope === null) {
    viewScoped.add(member);
    return null;
  }
  if (!can({ role: member.role, envScope: member.envScope }, action, { companyEnvIds })) {
    throw new ApiError('env_scope_denied', 'not allowed with access limited to some environments');
  }
  viewScoped.add(member);
  return visibleEnvironmentIds({ role: member.role, envScope: member.envScope }, companyEnvIds);
}

/**
 * `viewScope` for an API token (`ctx.principal` of kind `token`) on a `shown` or `objects` route: the environments whose data a list
 * may show, from `companyEnvIds` (the existing environments of the company, read in the transaction of the request). null for a token
 * of every environment (no filter); else its environments that still exist, never empty (`env_scope_denied` when none does). A single
 * object goes through `tokenObjectView` of core. Pass `ctx.principal` itself: the pipeline checks that the handler asked this for a
 * limited token, like `viewScope` for a limited member.
 */
export function tokenViewScope(principal: Principal, action: Action, companyEnvIds: readonly string[]): readonly string[] | null {
  viewingReach(action, 'tokenViewScope');
  if (principal.kind !== 'token') throw new FoundationError('tokenViewScope is for API tokens');
  // Already narrowed to the rights of its creator (the authenticator, `reread` in the transaction of the request).
  const scope: unknown = principal.envScope;
  if (scope === null) {
    viewScoped.add(principal);
    return null;
  }
  // A token without a readable scope is refused, never widened to every environment.
  const list: readonly unknown[] = Array.isArray(scope) ? scope : [];
  // A plain loop: `every` skips the holes of a sparse array and would accept it.
  let readable = Array.isArray(scope);
  for (let i = 0; i < list.length; i++) if (typeof list[i] !== 'string' || list[i] === '') readable = false;
  if (!readable) throw new ApiError('env_scope_denied', 'not allowed with access limited to some environments');
  const visible = companyEnvIds.filter((id) => list.includes(id));
  if (visible.length === 0) throw new ApiError('env_scope_denied', 'not allowed with access limited to some environments');
  viewScoped.add(principal);
  return visible;
}

/**
 * fieldRoles of a request: a field present in the body the client sent (an own key counts, also with null) needs its role.
 * `role` null: the caller has no role (an API token), so any such field is refused.
 */
export function enforceFieldRoles(endpoint: Endpoint, rawBody: unknown, role: Role | null): void {
  const entries = Object.entries(endpoint.fieldRoles);
  if (entries.length === 0 || typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) return;
  for (const [field, needed] of entries) {
    if (!Object.hasOwn(rawBody, field)) continue;
    if (!isRole(needed) || role === null || !roleAtLeast(role, needed)) {
      throw new ApiError('forbidden', 'your role does not allow changing this field', { field: `body.${field}` });
    }
  }
}
