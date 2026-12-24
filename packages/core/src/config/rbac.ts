// Roles, actions and access (BUSINESS_LOGIC 1, API tokens T2). Deny by default: an action that is not in the
// matrix, a role that is not known, a malformed scope, or an environment that cannot be proven all give "no".
// Answers of the owner (2026-12-01): Q-34 gives a role to the actions the matrix does not mention; Q-39 denies
// company-wide objects to limited scopes, takes a right from a token as soon as its creator loses it, and lets a
// member leave on their own (except the last owner); Q-51 lets a limited member see company-wide objects and the part
// of a service, check or incident that lies in their environments, and ties an invite to the rights of its sender.

export const ROLES = Object.freeze(['owner', 'admin', 'engineer', 'viewer'] as const);
export type Role = (typeof ROLES)[number];

const RANK: Readonly<Record<Role, number>> = { viewer: 0, engineer: 1, admin: 2, owner: 3 };

interface ActionSpec {
  /** The lowest role that may do it (the matrix is cumulative: every row is a superset of the one below). */
  readonly minRole: Role;
  /** What a limited env_scope means for the action. */
  readonly reach: ActionReach;
}

/**
 * - `company`: company-level. Denied to any limited scope, whatever environment the request names (a policy, a schedule
 *   or a status page serves all environments at once; members, secrets and the audit log belong to the company).
 * - `environments`: the object lives in environments. A limited subject must cover ALL of them, before and after.
 * - `shown`: looking at a company-wide object. A limited subject may, whatever its environments are (Q-51), as long as
 *   one of them still exists. Q-57 is open: such an object names services of other environments.
 * - `objects`: looking at services, checks or incidents, which live in environments (T-147). A limited subject may, as
 *   long as one of its environments still exists, and sees only what lies in them: a list is filtered by
 *   `visibleEnvironmentIds`, every object goes through `objectView` (Q-51). Only viewer-level reading actions have it.
 * - `self`: about the subject's own membership, never about an object of the company: leaving it (Q-39 16) and the member's own
 *   personal settings (T-332). Any valid scope gets it, limited or not, also one whose environments no longer exist or an empty one:
 *   nothing of the company is shown or changed. The handler touches only the rows of the subject itself (`user_id` = the caller).
 *   One exception, decided by the owner (Q-58, T-469): `swaps.accept`, the answer of the person asked to a swap of shifts
 *   addressed to them. Accepting writes an override of a company-wide schedule; the handler lets nobody but the person asked
 *   through (core oncall `acceptSwap`, `declineSwap`) and answers anybody else as the route did before.
 */
export type ActionReach = 'company' | 'environments' | 'shown' | 'objects' | 'self';

// One entry per row-cell of the matrix in BUSINESS_LOGIC 1, then the answer to Q-34. Anything else is denied.
const MATRIX = {
  'org.delete': { minRole: 'owner', reach: 'company' },
  'org.transfer_ownership': { minRole: 'owner', reach: 'company' },
  'members.manage': { minRole: 'admin', reach: 'company' },
  'roles.manage': { minRole: 'admin', reach: 'company' },
  'secrets.manage': { minRole: 'admin', reach: 'company' },
  'integrations.manage': { minRole: 'admin', reach: 'company' },
  'tokens.manage': { minRole: 'admin', reach: 'company' },
  'services.manage': { minRole: 'engineer', reach: 'environments' },
  'checks.manage': { minRole: 'engineer', reach: 'environments' },
  'rules.manage': { minRole: 'engineer', reach: 'environments' },
  'schedules.manage': { minRole: 'engineer', reach: 'company' },
  'policies.manage': { minRole: 'engineer', reach: 'company' },
  'incidents.ack': { minRole: 'engineer', reach: 'environments' },
  'incidents.escalate': { minRole: 'engineer', reach: 'environments' },
  'incidents.resolve': { minRole: 'engineer', reach: 'environments' },
  'incidents.note': { minRole: 'engineer', reach: 'environments' },
  'status_page.manage': { minRole: 'engineer', reach: 'company' },
  // Everything a viewer may open that has no entry of its own. Never for a limited subject: a service, a check and an
  // incident have the `objects` actions below, the company-wide objects their own. Open: who may see members,
  // integrations and agents without changing them (Q-57); company profile, channels, routes, templates and digest of a
  // limited member (Q-58). Until then none of them is opened to a limited member. Swaps: `swaps.accept` below.
  view: { minRole: 'viewer', reach: 'company' },
  // Q-51: a limited member sees the company-wide objects, but does not change them.
  'policies.view': { minRole: 'viewer', reach: 'shown' },
  'schedules.view': { minRole: 'viewer', reach: 'shown' },
  'status_page.view': { minRole: 'viewer', reach: 'shown' },
  'slo.view': { minRole: 'viewer', reach: 'shown' },
  'maintenance.view': { minRole: 'viewer', reach: 'shown' },
  // T-153: incident analytics. A limited member opens the screen while one of its environments exists; every number of it
  // (counts included) is made only from the data of the environments `visibleEnvironmentIds` gives.
  'analytics.view': { minRole: 'viewer', reach: 'shown' },
  // Q-58: defaults and the overrides of visible live environments (T-468).
  'rules.view': { minRole: 'viewer', reach: 'shown' },
  // Q-51, T-147: lists and pages of services, checks and incidents (with their results, deploys and notes). A limited
  // member gets the route; what it shows is filtered per object by `objectView` in the handler.
  'services.view': { minRole: 'viewer', reach: 'objects' },
  'checks.view': { minRole: 'viewer', reach: 'objects' },
  'incidents.view': { minRole: 'viewer', reach: 'objects' },
  // Q-34, owner only
  'org.export': { minRole: 'owner', reach: 'company' },
  'org.mfa_policy': { minRole: 'owner', reach: 'company' },
  // Q-34, owner and admin: company-level
  'environments.create': { minRole: 'admin', reach: 'company' },
  'environments.copy': { minRole: 'admin', reach: 'company' },
  'environments.edit': { minRole: 'admin', reach: 'company' },
  'environments.delete': { minRole: 'admin', reach: 'company' },
  'audit.view': { minRole: 'admin', reach: 'company' },
  'org.settings': { minRole: 'admin', reach: 'company' },
  'org.ai': { minRole: 'admin', reach: 'company' },
  'agents.manage': { minRole: 'admin', reach: 'company' },
  'status_page.domain': { minRole: 'admin', reach: 'company' },
  'imports.manage': { minRole: 'admin', reach: 'company' },
  // Q-34, owner, admin and engineer. An SLO and a maintenance window belong to services and have no environment of
  // their own (DATA_MODEL slos, maintenance_windows): they reach every environment, so a limited subject is denied.
  'slo.manage': { minRole: 'engineer', reach: 'company' },
  'maintenance.manage': { minRole: 'engineer', reach: 'company' },
  'deploys.mark': { minRole: 'engineer', reach: 'environments' },
  'postmortems.manage': { minRole: 'engineer', reach: 'environments' },
  'incidents.create': { minRole: 'engineer', reach: 'environments' },
  'checks.test': { minRole: 'engineer', reach: 'environments' },
  // Q-39 16: every member may leave on their own, a limited one too (the last owner may not: validateMemberLeave).
  'org.leave': { minRole: 'viewer', reach: 'self' },
  // T-332: the member's own personal settings in the company (personal notification rules, DATA_MODEL user_rules). Every member,
  // a limited one too, keeps their own; nobody reaches another person's through it.
  'me.settings': { minRole: 'viewer', reach: 'self' },
  // Q-58 (owner, 2026-12-24), T-469: the person asked accepts or declines a swap of shifts addressed to them, a limited engineer
  // too. Only the person asked: the handler checks it with the stored request (core oncall). Asking for a swap and cancelling
  // one stay `schedules.manage`; whether a viewer in a rotation may take part in swaps is open (Q-109).
  'swaps.accept': { minRole: 'engineer', reach: 'self' },
} as const satisfies Record<string, ActionSpec>;

export type Action = keyof typeof MATRIX;

/** The actions whose object lives in environments. */
export type EnvironmentAction = { [K in Action]: (typeof MATRIX)[K]['reach'] extends 'environments' ? K : never }[Action];

export const ACTIONS: readonly Action[] = Object.freeze(Object.keys(MATRIX) as Action[]);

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
 * Every environment the object of the action touches. A list needs all of them inside a limited scope: a service or
 * a check is changed only by a subject who covers ALL its environments, not just the one of the request.
 * `'all'` is for an object of every environment (a rule without `env_ids`): a limited subject never changes it.
 * An empty or missing list is never enough.
 * The list is the UNION of the environments before and after the change: the stored ones, so that the request cannot hide
 * any, and the requested ones, so that a limited subject cannot widen an object into environments outside the scope. For a
 * new object it is the requested ones, for a deletion the stored ones. A rule of every environment on either side makes it
 * `'all'`. Company-wide actions ignore the list (see the matrix).
 * A list says nothing about the service of the object: every change of a service, check, incident, deploy or rule is
 * decided by `canChange`, which takes both sides whole. `can` alone is for what has no object yet (showing a button).
 */
export interface AccessContext {
  /**
   * Ignored by `shown` and `objects` actions: for those `can` answers "may open the list or page", never "may see this
   * object" (that is `objectView`, with the object).
   */
  readonly envIds?: readonly string[] | 'all';
  /** The existing environments of the company: needed by `shown` and `objects` actions of a limited subject, else ignored. */
  readonly companyEnvIds?: readonly string[];
}

function isIdList(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) return false;
  // A plain loop: `every` skips the holes of a sparse array and would accept it.
  const list: readonly unknown[] = value;
  for (let i = 0; i < list.length; i++) if (typeof list[i] !== 'string' || list[i] === '') return false;
  return true;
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

/** Which group the action is in; null for an action that does not exist (and is denied to everybody). */
export function actionReach(action: string): ActionReach | null {
  return isAction(action) ? MATRIX[action].reach : null;
}

/**
 * Role x action x environments. Company-level actions are never given to a limited scope. Whether a limited subject sees
 * a service, a check or an incident is NOT answered here but by `objectView`: an `objects` action only says that the
 * subject may open such a list or page at all.
 */
export function can(subject: Subject, action: string, ctx: AccessContext = {}): boolean {
  if (!isRole(subject.role) || !isAction(action)) return false;
  const spec: ActionSpec = MATRIX[action];
  if (RANK[subject.role] < RANK[spec.minRole]) return false;
  const scope = readScope(subject.envScope);
  if (scope === 'invalid') return false;
  if (scope === null) return true;
  // An owner is never limited: such a record is corrupt and gets nothing.
  if (subject.role === 'owner') return false;
  if (spec.reach === 'self') return true;
  if (spec.reach === 'shown' || spec.reach === 'objects') {
    return isIdList(ctx.companyEnvIds) && ctx.companyEnvIds.some((id) => scope.includes(id));
  }
  if (spec.reach === 'company') return false;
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

// ---- Objects that live in environments: what is seen, what may be changed ----

// "Every environment", "no environment" and "not loaded" are three different answers, and a database says NULL for all of
// them: `array_agg` over no rows of `service_envs` is NULL, and a service without rows is ordinary. So the environments of
// a service are always a list (`COALESCE(array_agg(...), '{}')`, all rows, the disabled ones too: a switched off
// environment can be switched on); null, undefined and a missing property are refused for seeing and for changing.

/** Own list of a check or a rule. `null`: that of its service (Q-57 is open); for a rule: every environment. */
export type ObjectEnvs = readonly string[] | null;

interface OfService {
  readonly envIds: ObjectEnvs;
  readonly serviceEnvIds: readonly string[];
}

/** An incident of a service always has an environment list of its own: it does not take that of the service over. */
interface IncidentOfService {
  readonly envIds: readonly string[];
  readonly serviceEnvIds: readonly string[];
}

/**
 * An incident about something else than a service (an agent). It says so, and then it must have environments of its own.
 * A property of its own name on purpose: a word instead of the list in `serviceEnvIds` would make the property a
 * discriminant of the union, and TypeScript then accepts a check whose `serviceEnvIds` is optional (see the type test).
 */
interface WithoutService {
  readonly envIds: readonly string[];
  readonly service: 'none';
}

/** What `objectView` answers about. Rules, agents, secrets and the like are not seen through it (Q-57, Q-58 are open). */
export type ViewedObject =
  | { readonly kind: 'service'; readonly envIds: readonly string[] }
  | ({ readonly kind: 'check' } & OfService)
  | ({ readonly kind: 'incident' } & (IncidentOfService | WithoutService));

/**
 * What `canChange` answers about. A service carries the own environments of all its checks (`checkEnvIds`, one list for
 * all of them): changing or deleting it reaches those. Both lists of `after` are what will be stored: `checkEnvIds` are
 * those of the stored checks that REMAIN after the change, read from the database, not what the request says.
 */
export type ChangedObject =
  | { readonly kind: 'service'; readonly envIds: readonly string[]; readonly checkEnvIds: readonly string[] }
  | ({ readonly kind: 'check' } & OfService)
  | ({ readonly kind: 'incident' } & (IncidentOfService | WithoutService))
  | { readonly kind: 'deploy'; readonly envIds: readonly string[]; readonly serviceEnvIds: readonly string[] }
  | { readonly kind: 'rule'; readonly envIds: ObjectEnvs };

export type ObjectKind = ChangedObject['kind'];

type Envs = readonly string[] | 'all';

interface Place {
  /** The environments of the object itself. */
  readonly own: Envs;
  /** Those of its service; `'all'` when there is none to set a limit. */
  readonly home: Envs;
  /**
   * The list was missing (`null`) and is taken over from the service; read once, together with the list itself.
   * For a rule a null list is not taken over from anything: it means every environment (`own: 'all'`), so `inherited` only says
   * that the list was null.
   */
  readonly inherited: boolean;
  /** An incident that says it has no service. */
  readonly alone: boolean;
}

/** Where an object is. Null: another kind of object, or a list that is missing or malformed (see above). */
function placeOf(object: ViewedObject | ChangedObject): Place | null {
  const listed: unknown = object.envIds;
  if (object.kind === 'service') return isIdList(listed) ? { own: listed, home: 'all', inherited: false, alone: false } : null;
  if (object.kind === 'rule') {
    if (listed === null) return { own: 'all', home: 'all', inherited: true, alone: false };
    return isIdList(listed) ? { own: listed, home: 'all', inherited: false, alone: false } : null;
  }
  if (object.kind !== 'check' && object.kind !== 'incident' && object.kind !== 'deploy') return null;
  if ('service' in object) {
    // Both at once is a contradiction, not a choice.
    const alone = object.kind === 'incident' && object.service === 'none' && !('serviceEnvIds' in object);
    return alone && isIdList(listed) ? { own: listed, home: 'all', inherited: false, alone: true } : null;
  }
  const home: unknown = object.serviceEnvIds;
  if (!isIdList(home)) return null;
  // A deploy and an incident are always in an environment of their own; only a check may take over that of its service.
  if (listed === null) return object.kind === 'check' ? { own: home, home, inherited: true, alone: false } : null;
  return isIdList(listed) ? { own: listed, home, inherited: false, alone: false } : null;
}

function within(ids: Envs, limit: Envs): boolean {
  if (limit === 'all') return true;
  const inside = new Set(limit);
  return ids !== 'all' && ids.every((id) => inside.has(id));
}

/** What a subject sees of an object. `envIds` are the only environments whose data may be shown or counted. */
export interface ObjectView {
  readonly visible: boolean;
  readonly envIds: readonly string[];
}

// Shared by every refusal, so nobody may change it.
const NOT_VISIBLE: ObjectView = Object.freeze({ visible: false, envIds: Object.freeze([]) });

function viewWithin(scope: EnvScope | 'invalid', object: ViewedObject, companyEnvIds: readonly string[]): ObjectView {
  if (object.kind !== 'service' && object.kind !== 'check' && object.kind !== 'incident') return NOT_VISIBLE;
  const place = placeOf(object);
  if (scope === 'invalid' || place === null || !isIdList(companyEnvIds)) return NOT_VISIBLE;
  // An environment the service is not in gives nothing to see, whatever the list of the check says.
  const limits = [place.own, place.home, scope ?? 'all'].filter((x) => x !== 'all').map((ids) => new Set(ids));
  const envIds = companyEnvIds.filter((id) => limits.every((ids) => ids.has(id)));
  // Without a limit an object that is in no environment yet (a new service) is still seen.
  return { visible: scope === null || envIds.length > 0, envIds };
}

/**
 * Q-51: a service, a check or an incident is seen by whoever has at least ONE of its environments in scope, and only the
 * data of those environments may be shown: results, incidents, deploys, addresses and counts are filtered by `envIds`.
 * For a limited subject `visible` means a non-empty list. `companyEnvIds` are the environments of the company of the
 * subject, so an id of another company never comes back. Seeing gives no right to change anything: that is `canChange`.
 * Q-58 is open: names of services outside the scope in dependents and graph edges are not filtered here.
 */
export function objectView(subject: Subject, object: ViewedObject, companyEnvIds: readonly string[]): ObjectView {
  if (!isRole(subject.role)) return NOT_VISIBLE;
  const scope = readScope(subject.envScope);
  // An owner is never limited: such a record is corrupt (see `can`).
  if (subject.role === 'owner' && scope !== null) return NOT_VISIBLE;
  return viewWithin(scope, object, companyEnvIds);
}

/**
 * The object before and after a change. A new object says `'new'`, a deleted one `'deleted'`: an object that was not
 * found or not loaded (null, undefined) must not pass for one that is being created.
 */
export interface ObjectChange {
  /** The stored object with everything it carries, read (and locked) in the transaction that writes the change. */
  readonly before: ChangedObject | 'new';
  readonly after: ChangedObject | 'deleted';
}

interface Side extends Place {
  readonly kind: ObjectKind;
  /** The environments of the checks inside a service. */
  readonly inner: readonly string[];
  /** An own list is a non-empty part of the service, the checks of a service lie within it. */
  readonly consistent: boolean;
}

function readSide(object: ChangedObject): Side | null {
  if (typeof object !== 'object' || object === null) return null;
  const place = placeOf(object);
  if (place === null) return null;
  const { own, home, inherited, alone } = place;
  if (object.kind === 'service') {
    const inner: unknown = object.checkEnvIds;
    return isIdList(inner) ? { kind: object.kind, own, home, inherited, alone, inner, consistent: within(inner, own) } : null;
  }
  // A list taken over from the service may be empty, one of its own may not; a rule is in no service.
  const consistent = object.kind === 'rule' || inherited || (own.length > 0 && within(own, home));
  return { kind: object.kind, own, home, inherited, alone, inner: [], consistent };
}

function mentioned(side: Side): readonly string[] {
  return [side.own, side.home, side.inner].flatMap((ids) => (ids === 'all' ? [] : ids));
}

function sameEnvs(a: Envs, b: Envs): boolean {
  return within(a, b) && within(b, a);
}

/**
 * The rule behind `canChange` and `tokenCanChange`; the role and the scope of the token are checked by them.
 * 1. The sides are well formed and of the kind the action is about.
 * 2. Environments that are new in `after` belong to the company. Those that were there before may be gone.
 * 3. `after` is consistent. An object that is already out of step (its service has left the environment) may keep its
 *    place, so that an incident on it can still be closed and an administrator can repair it; it cannot get there.
 * 4. A limited subject covers every environment of both sides, its checks included, and both sides are consistent.
 */
function changeWithin(scope: EnvScope, kind: ObjectKind, change: ObjectChange, companyEnvIds: readonly string[], flow: Flow): boolean {
  if (!isIdList(companyEnvIds)) return false;
  if (!flowAllows(flow, change)) return false;
  const before: Side | 'none' | null = change.before === 'new' ? 'none' : readSide(change.before);
  const after: Side | 'none' | null = change.after === 'deleted' ? 'none' : readSide(change.after);
  if (before === null || after === null) return false;
  const sides = [before, after].filter((side): side is Side => side !== 'none');
  if (sides.length === 0 || sides.some((side) => side.kind !== kind)) return false;
  // An incident of a service stays one, an incident without a service stays one: it is not moved from one to the other.
  if (before !== 'none' && after !== 'none' && kind === 'incident' && before.alone !== after.alone) return false;
  const company = new Set(companyEnvIds);
  if (after !== 'none') {
    const known = new Set(before === 'none' ? [] : mentioned(before));
    if (!mentioned(after).every((id) => known.has(id) || company.has(id))) return false;
    const stays = before !== 'none' && !before.consistent && sameEnvs(before.own, after.own) && sameEnvs(before.home, after.home) && sameEnvs(before.inner, after.inner);
    if (!after.consistent && !stays) return false;
  }
  if (scope === null) return true;
  const limit = scope.filter((id) => company.has(id));
  return sides.every((side) => side.consistent && side.own.length > 0 && within(side.own, limit));
}

/**
 * The transitions an action makes: `create` needs a new object and gives one, `update` an object on both sides, `any` also
 * allows deletion and has no rule. A person and a token are asked the same: a token names the action it is used for.
 */
type Flow = 'any' | 'create' | 'update';

function flowAllows(flow: Flow, change: ObjectChange): boolean {
  if (flow === 'any') return true;
  if (flow !== 'create' && flow !== 'update') return false;
  const isNew = change.before === 'new';
  return change.after !== 'deleted' && isNew === (flow === 'create');
}

// The kind of object every action is about. Q-58 is open: a limited member may change a rule and cannot see it, and
// whether a check may reference a company-wide secret is not decided by `checks.manage` and `checks.test`.
const ACTION_KIND: Readonly<Record<EnvironmentAction, ObjectKind>> = {
  'services.manage': 'service',
  'checks.manage': 'check',
  'checks.test': 'check',
  'rules.manage': 'rule',
  'incidents.create': 'incident',
  'incidents.ack': 'incident',
  'incidents.escalate': 'incident',
  'incidents.resolve': 'incident',
  'incidents.note': 'incident',
  'postmortems.manage': 'incident',
  'deploys.mark': 'deploy',
};

// Every action has a row; an action without one is not an environment action and is denied (`isEnvironmentAction`).
const ACTION_FLOW: Readonly<Record<EnvironmentAction, Flow>> = {
  'services.manage': 'any',
  'checks.manage': 'any',
  // POST /checks/test runs an unsaved draft once (T-129 review I1): create-shaped, so the API passes
  // `{ before: 'new', after: draft }` and every environment of the draft is checked against the company (T2) and its service
  // (T1). Never the draft on both sides: a `before` makes its environments "known" and skips the company check (a foreign
  // env_id would run through the agent of another company). A stored `before` and a deletion are refused. The draft is
  // `{ kind: 'check', envIds: [env_id], serviceEnvIds }`: the stored environments of its service, read from the database in
  // the company of the request; for a wizard draft whose service does not exist yet, `[env_id]`. A stored check is tested
  // the same way, as `{ before: 'new', after: stored }` with `envIds: [env_id]`.
  'checks.test': 'create',
  'rules.manage': 'any',
  'incidents.create': 'create',
  'incidents.ack': 'update',
  'incidents.escalate': 'update',
  'incidents.resolve': 'update',
  'incidents.note': 'update',
  'postmortems.manage': 'update',
  'deploys.mark': 'create',
};

function isEnvironmentAction(action: unknown): action is EnvironmentAction {
  return typeof action === 'string' && Object.hasOwn(ACTION_KIND, action) && Object.hasOwn(ACTION_FLOW, action);
}

/**
 * Whether the subject may make this change: a limited subject covers ALL the environments of the object, before AND
 * after, and no change leaves an object outside its service or in an environment of another company. `companyEnvIds` are
 * the existing environments of the company of the subject. Not for company-wide objects: those have no sides.
 */
export function canChange(subject: Subject, action: string, change: ObjectChange, companyEnvIds: readonly string[]): boolean {
  if (!isRole(subject.role) || !isEnvironmentAction(action) || RANK[subject.role] < RANK[MATRIX[action].minRole]) return false;
  const scope = readScope(subject.envScope);
  if (scope === 'invalid') return false;
  // An owner is never limited: such a record is corrupt (see `can`).
  if (subject.role === 'owner' && scope !== null) return false;
  return changeWithin(scope, ACTION_KIND[action], change, companyEnvIds, ACTION_FLOW[action]);
}

// ---- API tokens (T2) ----

export const TOKEN_SCOPES = Object.freeze([
  'deploys:write',
  'incidents:read',
  'incidents:write',
  'services:write',
  'checks:write',
  'heartbeat:write',
  'metrics:read',
] as const);
export type TokenScope = (typeof TOKEN_SCOPES)[number];

// The role a person needs to use the same right themselves. Only unlimited admins and owners issue tokens, so no
// scope may ask for more than an admin has: the type keeps it that way.
const SCOPE_MIN_ROLE: Readonly<Record<TokenScope, Exclude<Role, 'owner'>>> = {
  'deploys:write': 'engineer',
  'incidents:read': 'viewer',
  'incidents:write': 'engineer',
  'services:write': 'engineer',
  'checks:write': 'engineer',
  'heartbeat:write': 'engineer',
  'metrics:read': 'viewer',
};

// What a scope is about: a scope that is missing on a side gives nothing there. Writes do not imply reads, with two
// exceptions (Q-58, owner 2026-12-24; T-481): `services:write` also reads the services it may write, and `checks:write` the
// checks it may write and the services they belong to (a check is listed and created under its service), both within the
// environments of the token (Terraform reads what it manages). Which routes a scope reaches is the API's business: a
// `checks:write` token reads a service only on the checks routes.
const SCOPE_CHANGES: Readonly<Record<TokenScope, ObjectKind | null>> = {
  'deploys:write': 'deploy',
  'incidents:read': null,
  'incidents:write': 'incident',
  'services:write': 'service',
  'checks:write': 'check',
  // A ping changes nothing: the heartbeat route asks `tokenCan`.
  'heartbeat:write': null,
  'metrics:read': null,
};
const SCOPE_SHOWS: Readonly<Record<TokenScope, readonly ViewedObject['kind'][]>> = {
  'deploys:write': [],
  'incidents:read': ['incident'],
  'incidents:write': [],
  'services:write': ['service'],
  'checks:write': ['check', 'service'],
  'heartbeat:write': [],
  'metrics:read': ['service', 'check'],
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

/** What a token may do now. */
export interface TokenRights {
  readonly scopes: readonly TokenScope[];
  readonly envScope: EnvScope;
}

const NO_RIGHTS: TokenRights = Object.freeze({ scopes: Object.freeze([]), envScope: Object.freeze([]) });

/**
 * Rights of a token: the intersection of what it was issued with and what its creator may do with the CURRENT role,
 * env_scope and membership (Q-39). `creator` is the membership in the company of the token; null when there is none
 * any more. Comparing the result for the membership now and after a change gives the warning shown in advance.
 */
export function tokenRights(token: TokenSubject, creator: MemberRecord | null): TokenRights {
  if (creator === null || creator === undefined || !isRole(creator.role)) return NO_RIGHTS;
  const rank = RANK[creator.role];
  const own = readScope(token.envScope);
  const limit = readScope(creator.envScope);
  if (own === 'invalid' || limit === 'invalid' || !Array.isArray(token.scopes)) return NO_RIGHTS;
  // An owner is never limited: such a record is corrupt (see `can`).
  if (creator.role === 'owner' && limit !== null) return NO_RIGHTS;
  return {
    scopes: TOKEN_SCOPES.filter((s) => token.scopes.includes(s) && rank >= RANK[SCOPE_MIN_ROLE[s]]),
    envScope: own === null ? limit : limit === null ? own : own.filter((id) => limit.includes(id)),
  };
}

/** The rights a token has at `now`, or null when it does not carry the scope or has expired. */
function activeRights(token: TokenSubject, scope: string, now: number, creator: MemberRecord | null): TokenRights | null {
  if (!isTokenScope(scope) || !Number.isFinite(now)) return null;
  const exp: unknown = token.expiresAt;
  if (exp !== null && (typeof exp !== 'number' || !Number.isFinite(exp) || now >= exp)) return null;
  const rights = tokenRights(token, creator);
  return rights.scopes.includes(scope) ? rights : null;
}

/**
 * Scope check for a token request. `now` is epoch milliseconds and must be finite; a malformed token is denied.
 * `creator` is read from the database for this request, not stored with the token. A limited token needs ALL the
 * environments of the context, also for reading: what it sees of an object in several of them is `tokenObjectView`.
 * Like `can`, it knows nothing about the service of an object: every change of an object goes through `tokenCanChange`.
 */
export function tokenCan(token: TokenSubject, scope: string, now: number, ctx: AccessContext, creator: MemberRecord | null): boolean {
  const rights = activeRights(token, scope, now, creator);
  if (rights === null) return false;
  return rights.envScope === null || envsInScope(rights.envScope, ctx.envIds);
}

/** `objectView` for a token: the same rule within the intersection with its creator, for the objects the scope is about. */
export function tokenObjectView(
  token: TokenSubject,
  scope: string,
  now: number,
  object: ViewedObject,
  companyEnvIds: readonly string[],
  creator: MemberRecord | null,
): ObjectView {
  const rights = activeRights(token, scope, now, creator);
  if (rights === null || !isTokenScope(scope) || !SCOPE_SHOWS[scope].includes(object.kind)) return NOT_VISIBLE;
  return viewWithin(rights.envScope, object, companyEnvIds);
}

/**
 * `canChange` for a token: the same rule within the intersection with its creator. `scope` is the scope the route needs,
 * `action` the action of the matrix the route performs (T-129): the scope must be about the kind of object of the action,
 * and the change must be one of the transitions of that action (an incident token deletes no incident, a deploy token
 * rewrites no deploy). An action that is not an environment action of the matrix denies.
 */
export function tokenCanChange(
  token: TokenSubject,
  scope: string,
  action: string,
  now: number,
  change: ObjectChange,
  companyEnvIds: readonly string[],
  creator: MemberRecord | null,
): boolean {
  if (!isEnvironmentAction(action)) return false;
  const rights = activeRights(token, scope, now, creator);
  if (rights === null || !isTokenScope(scope)) return false;
  const kind = SCOPE_CHANGES[scope];
  // `activeRights` has a creator with a known role. A token never does what its creator may not do in person.
  if (kind === null || kind !== ACTION_KIND[action] || creator === null || creator === undefined || !isRole(creator.role)) return false;
  if (RANK[creator.role] < RANK[MATRIX[action].minRole]) return false;
  return changeWithin(rights.envScope, kind, change, companyEnvIds, ACTION_FLOW[action]);
}

export type TokenGrantError =
  | { readonly code: 'not_allowed' }
  | { readonly code: 'no_scopes' }
  | { readonly code: 'unknown_scope'; readonly scope: string }
  | { readonly code: 'env_scope_invalid' }
  | { readonly code: 'env_scope_empty' }
  | { readonly code: 'env_scope_unknown' }
  | { readonly code: 'now_invalid' }
  | { readonly code: 'expiry_invalid' }
  | { readonly code: 'expiry_in_past' };

/**
 * Whether `creator` may issue this token. Creating tokens is org-level, so only an unlimited admin or owner may.
 * `expiresAt` is epoch milliseconds or null (no expiry); `now` must be finite, otherwise nothing is issued.
 * `companyEnvIds` are the existing environments of the company: a token is limited to some of those.
 */
export function validateTokenGrant(
  creator: Subject,
  scopes: readonly string[],
  envScope: EnvScope,
  expiresAt: number | null,
  now: number,
  companyEnvIds: readonly string[],
): readonly TokenGrantError[] {
  if (!can(creator, 'tokens.manage')) return [{ code: 'not_allowed' }];
  const errors: TokenGrantError[] = [];
  if (!Array.isArray(scopes) || scopes.length === 0) errors.push({ code: 'no_scopes' });
  else {
    for (const s of new Set<unknown>(scopes)) {
      // Not `String(s)`: it throws on objects without a prototype.
      if (!isTokenScope(s)) errors.push({ code: 'unknown_scope', scope: typeof s === 'string' ? s : typeof s });
    }
  }
  const scope = readScope(envScope);
  if (scope === 'invalid') errors.push({ code: 'env_scope_invalid' });
  else if (scope !== null && scope.length === 0) errors.push({ code: 'env_scope_empty' });
  else if (scope !== null && !knownEnvs(scope, companyEnvIds)) errors.push({ code: 'env_scope_unknown' });
  if (!Number.isFinite(now)) errors.push({ code: 'now_invalid' });
  const exp: unknown = expiresAt;
  if (exp !== null && (typeof exp !== 'number' || !Number.isFinite(exp))) errors.push({ code: 'expiry_invalid' });
  else if (typeof exp === 'number' && exp <= now) errors.push({ code: 'expiry_in_past' });
  return errors;
}

// ---- Invites ----

export const INVITE_ROLES = Object.freeze(['admin', 'engineer', 'viewer'] as const);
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
  | 'owner_count_invalid'
  | 'target_role_invalid'
  | 'self_removal_is_leaving'
  | 'env_scope_invalid'
  | 'env_scope_empty'
  | 'env_scope_unknown'
  | 'owner_cannot_be_limited'
  | 'already_member'
  | 'transfer_to_self'
  | 'transfer_target_limited';

/** Every id is an environment of the company; a list of environments that is not one proves nothing. */
function knownEnvs(ids: readonly string[], companyEnvIds: unknown): boolean {
  return isIdList(companyEnvIds) && ids.every((id) => companyEnvIds.includes(id));
}

// The form of a scope; which environments it names is a separate question (`unknownEnvs`).
function scopeErrors(role: string, envScope: unknown): MemberChangeError[] {
  const scope = readScope(envScope);
  if (scope === 'invalid') return ['env_scope_invalid'];
  if (scope === null) return [];
  const errors: MemberChangeError[] = [];
  if (scope.length === 0) errors.push('env_scope_empty');
  if (role === 'owner') errors.push('owner_cannot_be_limited');
  return errors;
}

/** `kept` are the ids the record has already: they may be gone by now, only the new ones must exist. */
function unknownEnvs(envScope: unknown, kept: unknown, companyEnvIds: readonly string[]): MemberChangeError[] {
  const scope = readScope(envScope);
  if (scope === 'invalid' || scope === null) return [];
  const added = isIdList(kept) ? scope.filter((id) => !kept.includes(id)) : scope;
  return knownEnvs(added, companyEnvIds) ? [] : ['env_scope_unknown'];
}

/** The number of owners comes from the database: anything but a whole number of at least one is not an answer. */
function ownerCountErrors(ownerCount: unknown): MemberChangeError[] {
  return typeof ownerCount === 'number' && Number.isSafeInteger(ownerCount) && ownerCount >= 1 ? [] : ['owner_count_invalid'];
}

/**
 * Changing a member's role and environments. Only an owner touches an owner; nobody becomes an owner this way
 * (that is a transfer); the last owner keeps the role. `ownerCount` is the number of owners now, read in the same
 * transaction that writes the change (two owners demoting each other at once would otherwise leave none).
 * `companyEnvIds` are the existing environments of the company: the ids that are new in the scope must be among them.
 */
export function validateMemberUpdate(
  actor: Subject,
  target: MemberRecord,
  newRole: string,
  newEnvScope: EnvScope,
  ownerCount: number,
  companyEnvIds: readonly string[],
): readonly MemberChangeError[] {
  if (!can(actor, 'roles.manage')) return ['not_allowed'];
  const errors: MemberChangeError[] = ownerCountErrors(ownerCount);
  if (!isRole(target.role)) errors.push('target_role_invalid');
  if (target.role === 'owner' && actor.role !== 'owner') errors.push('target_is_owner');
  if (!isRole(newRole)) errors.push('role_invalid');
  else if (newRole === 'owner' && target.role !== 'owner') errors.push('owner_via_transfer_only');
  if (target.role === 'owner' && newRole !== 'owner' && ownerCount <= 1) errors.push('last_owner');
  errors.push(...scopeErrors(newRole, newEnvScope), ...unknownEnvs(newEnvScope, target.envScope, companyEnvIds));
  return errors;
}

/** Removing another member. A member who removes themselves leaves: that is `validateMemberLeave`. */
export function validateMemberRemoval(actor: Subject, target: MemberRecord, targetIsActor: boolean, ownerCount: number): readonly MemberChangeError[] {
  if (!can(actor, 'members.manage')) return ['not_allowed'];
  const errors: MemberChangeError[] = ownerCountErrors(ownerCount);
  if (targetIsActor !== false) errors.push('self_removal_is_leaving');
  if (!isRole(target.role)) errors.push('target_role_invalid');
  if (target.role === 'owner') {
    if (actor.role !== 'owner') errors.push('target_is_owner');
    if (ownerCount <= 1) errors.push('last_owner');
  }
  return errors;
}

/** A member leaving on their own (Q-39): everybody may, without the right to manage members; the last owner may not. */
export function validateMemberLeave(member: MemberRecord, ownerCount: number): readonly MemberChangeError[] {
  const errors: MemberChangeError[] = ownerCountErrors(ownerCount);
  if (!isRole(member.role)) errors.push('target_role_invalid');
  if (member.role === 'owner' && ownerCount <= 1) errors.push('last_owner');
  return errors;
}

/** Handing the ownership to another member. The target must not have a limited scope (an owner is never limited). */
export function validateOwnershipTransfer(actor: Subject, target: MemberRecord, targetIsActor: boolean): readonly MemberChangeError[] {
  if (!can(actor, 'org.transfer_ownership')) return ['not_allowed'];
  const errors: MemberChangeError[] = [];
  if (targetIsActor !== false) errors.push('transfer_to_self');
  if (!isRole(target.role)) errors.push('role_invalid');
  if (target.envScope !== null) errors.push('transfer_target_limited');
  return errors;
}

/**
 * Who may invite and with what. The invited address is not editable on acceptance (it comes from the invite).
 * `existingMemberRole` is the role of a member that already has this email, or null.
 * `companyEnvIds` are the existing environments of the company: an invite is limited to some of those.
 */
export function validateInvite(
  inviter: Subject,
  role: string,
  envScope: EnvScope,
  existingMemberRole: string | null,
  companyEnvIds: readonly string[],
): readonly MemberChangeError[] {
  if (!can(inviter, 'members.manage')) return ['not_allowed'];
  const errors: MemberChangeError[] = [];
  if (existingMemberRole !== null) errors.push('already_member');
  if (!isInviteRole(role)) errors.push('role_invalid');
  errors.push(...scopeErrors(role, envScope), ...unknownEnvs(envScope, [], companyEnvIds));
  return errors;
}

export type InviteAcceptError = 'invite_expired' | 'invite_accepted' | 'inviter_lost_rights' | MemberChangeError;

/** The invite as stored: its role and scope are checked again, the row may be older than the rules. */
export interface StoredInvite extends InviteState {
  readonly role: string;
  readonly envScope: EnvScope;
}

/**
 * Everything that may have changed between sending an invite and accepting it. `existingMemberRole` is the role of a
 * member that has the invited email now, or null. The address is taken from the invite and is not an input here.
 * Two acceptances at once are the caller's transaction: mark `accepted_at` with a conditional update.
 * `inviter` is the membership of the sender now, null when there is none any more: an invite is not usable after its
 * sender lost the right to invite (Q-51). It is read and locked in the transaction that adds the member: otherwise the
 * sender may lose the right between the check and the write.
 * An environment of the invite that was deleted since gives the member nothing (a scope never widens).
 */
export function validateInviteAcceptance(
  invite: StoredInvite,
  existingMemberRole: string | null,
  now: number,
  inviter: MemberRecord | null,
): readonly InviteAcceptError[] {
  const errors: InviteAcceptError[] = [];
  const status = inviteStatus(invite, now);
  if (status !== 'valid') errors.push(status === 'accepted' ? 'invite_accepted' : 'invite_expired');
  if (existingMemberRole !== null) errors.push('already_member');
  if (!isInviteRole(invite.role)) errors.push('role_invalid');
  errors.push(...scopeErrors(invite.role, invite.envScope));
  if (inviter === null || inviter === undefined || !can(inviter, 'members.manage')) errors.push('inviter_lost_rights');
  return errors;
}
