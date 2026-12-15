// Who sees and changes an incident (Q-51, T-147): a member (ctx.member, also the person of a push/Telegram action token) or an API token
// (ctx.principal). Both go through core with the environments of the company read in the transaction of the request: viewScope /
// tokenViewScope for a list, objectView for one incident (404 when not visible), canChange / tokenCanChange for every change with the
// stored incident read and locked in the same transaction. The same pattern as the checks and services modules. An action token is
// further bound to its own incident (assertOwnIncident, T-239).
import { can, canChange, type ChangedObject, type ObjectView, objectView, type Subject, tokenCan, tokenCanChange } from '@dozor/core/config';
import { ApiError, FoundationError, type RequestContext, tokenViewScope, viewScope } from '../../app/index.ts';
import { type LoadedTokenAccess, loadTokenAccess } from '../tokens/access.ts';
import type { Query } from './escalate.ts';

const TOKEN_SCOPE = 'incidents:write';

export type IncidentAction = 'incidents.ack' | 'incidents.escalate' | 'incidents.resolve' | 'incidents.note' | 'postmortems.manage';

export const incidentNotFound = (): ApiError => new ApiError('not_found', 'no such incident');
const scopeDenied = (): ApiError => new ApiError('env_scope_denied', 'not allowed with access limited to some environments');

/**
 * A push or Telegram action token acts on its own incident only (T-239): `id` (the path, lower case) must be the incident of the token,
 * else 404 as if it did not exist, before anything is read, locked or written (the token stays good for its own incident). Every other
 * caller passes. Called by every incident route that takes an id, also those whose contract does not accept the action way.
 */
export function assertOwnIncident(ctx: RequestContext, id: string): void {
  if (ctx.principal.kind === 'action_token' && ctx.principal.incidentId.toLowerCase() !== id.toLowerCase()) throw incidentNotFound();
}

/** What core needs to place an incident: its environment and, when it is about a service that still exists, the service's. */
export interface IncidentPlace {
  readonly envId: string;
  /** null: no service (an agent incident) or the service is gone (an incident outlives what it is about). */
  readonly serviceEnvIds: readonly string[] | null;
}

/** The environments of the root service of an incident (every row of service_envs); null when it has none or the service is gone. */
export async function placeOf(query: Query, orgId: string, envId: string, rootServiceId: string | null): Promise<IncidentPlace> {
  if (rootServiceId === null) return { envId, serviceEnvIds: null };
  const rows = await query(
    `SELECT s.id, coalesce(array_remove(array_agg(se.env_id), NULL), '{}') AS env_ids
       FROM services s LEFT JOIN service_envs se ON se.org_id = s.org_id AND se.service_id = s.id
      WHERE s.org_id = $1 AND s.id = $2 GROUP BY s.id`,
    [orgId, rootServiceId],
  );
  const row = rows[0];
  if (row === undefined) return { envId, serviceEnvIds: null };
  const ids = Array.isArray(row['env_ids']) ? row['env_ids'].filter((x): x is string => typeof x === 'string') : [];
  return { envId, serviceEnvIds: ids };
}

/** The incident as core takes it. Environments that no longer exist or are archived grant nothing and are left out. */
export function incidentObject(place: IncidentPlace, companyEnvIds: readonly string[]): ChangedObject & { kind: 'incident' } {
  const company = new Set(companyEnvIds);
  const envIds = [place.envId].filter((id) => company.has(id));
  if (place.serviceEnvIds === null) return { kind: 'incident', envIds, service: 'none' };
  return { kind: 'incident', envIds, serviceEnvIds: place.serviceEnvIds.filter((id) => company.has(id)) };
}

/**
 * What the caller sees of an incident. A token with `incidents:read` or `incidents:write` sees what a viewer with its environments sees
 * (as read again by the pipeline in this transaction, already narrowed to its creator): the interim of the services and checks modules
 * (DECISIONS 2026-12-04, until T-178).
 */
export function incidentView(ctx: RequestContext, place: IncidentPlace, companyEnvIds: readonly string[]): ObjectView {
  // The object for seeing keeps archived environments out the same way core does (it intersects with companyEnvIds itself).
  const object =
    place.serviceEnvIds === null
      ? ({ kind: 'incident', envIds: [place.envId], service: 'none' } as const)
      : ({ kind: 'incident', envIds: [place.envId], serviceEnvIds: place.serviceEnvIds } as const);
  if (ctx.member !== null) return objectView(ctx.member, object, companyEnvIds);
  if (ctx.principal.kind === 'token') return objectView({ role: 'viewer', envScope: ctx.principal.envScope }, object, companyEnvIds);
  return { visible: false, envIds: [] };
}

/** The environments a viewing route may show: null for a caller of every environment. Asks the foundation for the caller itself. */
export function listScope(ctx: RequestContext, companyEnvIds: readonly string[]): readonly string[] | null {
  if (ctx.action === null) throw new FoundationError('a viewing route names its action');
  if (ctx.member !== null) return viewScope(ctx.member, ctx.action, companyEnvIds);
  if (ctx.principal.kind === 'token') return tokenViewScope(ctx.principal, ctx.action, companyEnvIds);
  throw new ApiError('forbidden', 'not a member of the company');
}

function isLimited(ctx: RequestContext): boolean {
  if (ctx.member !== null) return ctx.member.envScope !== null;
  return ctx.principal.kind === 'token' && ctx.principal.envScope !== null;
}

/**
 * Who acts on an incident.
 *  - `eventActorId`: actor_id of the events written (a person: the user; an API token: the token id).
 *  - `userId`: the user an incident column may name (acked_by references memberships). A person: the user. An API token: the user who
 *    created it, while still a member (orchestrator interim until Q-100 is answered); null when the creator left. It comes with the
 *    token access (TokenAccess creatorId, T-248): this module never reads api_tokens itself.
 */
export interface Actor {
  readonly eventActorId: string;
  readonly userId: string | null;
}

/**
 * The API token of the request read again with a share lock (tokens module: the membership of its creator, then the token row); null
 * for any other caller (a member's membership was share-locked by the pipeline). Called BEFORE the incident row is locked (T-248, review
 * of T-055): the lock order of a change is company, then membership and token, then the incident, as the removal of a member takes them
 * (company, membership, then the token and incidents.acked_by its ON DELETE SET NULL updates). A change that held the incident and then
 * waited for the membership would deadlock with that removal (incidents.integration.ts, lock.test.ts).
 */
export async function callerTokenAccess(ctx: RequestContext): Promise<LoadedTokenAccess | null> {
  if (ctx.principal.kind !== 'token' || ctx.tenant === null) return null;
  return loadTokenAccess(ctx.tenant, ctx.principal, 'share');
}

/** The token access read for this request (callerTokenAccess); a token caller without it is a defect of the route (fail closed). */
function tokenAccessOf(ctx: RequestContext, access: LoadedTokenAccess | null): LoadedTokenAccess | null {
  if (ctx.principal.kind !== 'token') return null;
  if (access === null || access.tokenId !== ctx.principal.tokenId) throw new FoundationError('a token change reads the token (callerTokenAccess) before the incident');
  return access;
}

/** A limited caller none of whose environments still exists: refused before any incident is looked at (as on the viewing routes). */
export function assertScopeAlive(ctx: RequestContext, companyEnvIds: readonly string[]): void {
  const scope = ctx.member !== null ? ctx.member.envScope : ctx.principal.kind === 'token' ? ctx.principal.envScope : null;
  if (scope !== null && !scope.some((id) => companyEnvIds.includes(id))) throw scopeDenied();
}

/**
 * Every change of a stored incident (an update in core's terms: before and after are the same incident, nothing moves it). A token
 * comes as `access`, read by callerTokenAccess before the incident was locked (null for any other caller). Refused: a limited caller
 * gets `env_scope_denied`; an unlimited one `forbidden` (its role, or the rights of the creator of a token), or `invalid_state` when
 * the environment of the incident is archived or gone (Q-65).
 */
export function assertMayChange(ctx: RequestContext, action: IncidentAction, place: IncidentPlace, companyEnvIds: readonly string[], access: LoadedTokenAccess | null): Actor {
  const object = incidentObject(place, companyEnvIds);
  const change = { before: object, after: object };
  let actor: Actor | null = null;
  if (ctx.member !== null) {
    if (canChange(ctx.member, action, change, companyEnvIds)) actor = { eventActorId: ctx.member.userId, userId: ctx.member.userId };
  } else {
    const token = tokenAccessOf(ctx, access);
    if (token !== null && tokenCanChange(token.token, TOKEN_SCOPE, action, ctx.now.getTime(), change, companyEnvIds, token.creator)) {
      // The membership of the creator is share-locked by callerTokenAccess: it stays while this transaction runs.
      actor = { eventActorId: token.tokenId, userId: token.creator === null ? null : token.creatorId };
    }
  }
  if (actor !== null) return actor;
  if (isLimited(ctx)) throw scopeDenied();
  if (ctx.member === null && ctx.principal.kind !== 'token') throw new ApiError('forbidden', 'not a member of the company');
  if (companyEnvIds.includes(place.envId)) throw new ApiError('forbidden', 'your role does not allow this');
  throw new ApiError('invalid_state', 'the environment of this incident is archived');
}

/**
 * POST /incidents/{id}/status-page (T-268): the contract action is `status_page.manage`, a company action (core reach `company`): the
 * pipeline already refused a limited member, a limited token and a role below engineer. Here, for the incident the caller sees:
 *  - a member: the pipeline's check is the whole rule (the status pages serve every environment at once);
 *  - an API token (`incidents:write`): read again with a share lock; it must still be active, and its creator must still be a member who
 *    may manage status pages in person (a token never does what its creator may not, Q-39).
 * The environment of the incident must still be live: an archived one is `invalid_state` (Q-65, as the other changes).
 * Returns the actor_id of the event: the user, or the token id (Q-100 interim). A token comes as `access` (callerTokenAccess, read
 * before the incident was locked).
 */
export function assertMayPublish(ctx: RequestContext, place: IncidentPlace, companyEnvIds: readonly string[], token: LoadedTokenAccess | null): string {
  let actorId: string | null = null;
  if (ctx.member !== null) {
    if (can(ctx.member, 'status_page.manage')) actorId = ctx.member.userId;
  } else {
    const access = tokenAccessOf(ctx, token);
    if (access !== null) actorId = publisherToken(ctx, place, access);
  }
  if (actorId === null) {
    if (isLimited(ctx)) throw scopeDenied();
    throw new ApiError('forbidden', 'your role does not allow this');
  }
  if (!companyEnvIds.includes(place.envId)) throw new ApiError('invalid_state', 'the environment of this incident is archived');
  return actorId;
}

/** The token id when the token may publish for this incident now, else null. */
function publisherToken(ctx: RequestContext, place: IncidentPlace, access: LoadedTokenAccess): string | null {
  const live = tokenCan(access.token, TOKEN_SCOPE, ctx.now.getTime(), { envIds: [place.envId] }, access.creator);
  return live && access.token.envScope === null && access.creator !== null && can(access.creator, 'status_page.manage') ? access.tokenId : null;
}

/** Where a manual incident is to be opened, as read in the transaction of the request. */
export interface NewIncidentPlace {
  readonly envId: string;
  /** The environment row: missing, archived (Q-65), or live. */
  readonly env: 'missing' | 'archived' | 'live';
  /** null: no service named. Else every environment of the service (all rows of service_envs), or 'missing' when it does not exist. */
  readonly serviceEnvIds: readonly string[] | 'missing' | null;
}

/** The subject that sees for the caller (a token: a viewer with its environments, as incidentView). */
function seer(ctx: RequestContext): Subject | null {
  if (ctx.member !== null) return ctx.member;
  if (ctx.principal.kind === 'token') return { role: 'viewer', envScope: ctx.principal.envScope };
  return null;
}

/**
 * POST /incidents (core action `incidents.create`, flow `create`: `{ before: 'new', after: the incident }`). Refused in this order, so
 * that a limited caller learns nothing about what lies outside its environments (as POST /deploys):
 *  1. a service the caller cannot see is answered like one that does not exist (404, body.service_id);
 *  2. an environment outside a limited scope: env_scope_denied (body.env_id);
 *  3. an environment that does not exist: validation_failed; an archived one: invalid_state (Q-65, the engine's env_archived);
 *  4. an environment that is not one of the service (T1, the engine's env_not_in_service): validation_failed (body.env_id);
 *  5. core decides with canChange / tokenCanChange (role, rights of the token's creator).
 * Returns the actor of the events: the user, or the token id (Q-100 interim). A token comes as `access` (callerTokenAccess, read before
 * the environment and the service are locked: company, then membership and token, then the objects, as for every change).
 */
export function assertMayCreate(ctx: RequestContext, place: NewIncidentPlace, companyEnvIds: readonly string[], access: LoadedTokenAccess | null): string {
  const subject = seer(ctx);
  if (subject === null) throw new ApiError('forbidden', 'not a member of the company');
  const { serviceEnvIds } = place;
  if (serviceEnvIds === 'missing') throw new ApiError('not_found', 'no such service', { field: 'body.service_id' });
  if (serviceEnvIds !== null && !objectView(subject, { kind: 'service', envIds: serviceEnvIds }, companyEnvIds).visible) {
    throw new ApiError('not_found', 'no such service', { field: 'body.service_id' });
  }
  if (subject.envScope !== null && !subject.envScope.includes(place.envId)) {
    throw new ApiError('env_scope_denied', 'not allowed with access limited to some environments', { field: 'body.env_id' });
  }
  if (place.env === 'missing') throw new ApiError('validation_failed', 'no such environment', { field: 'body.env_id' });
  if (place.env === 'archived') throw new ApiError('invalid_state', 'the environment is archived', { field: 'body.env_id' });
  if (serviceEnvIds !== null && !serviceEnvIds.includes(place.envId)) {
    throw new ApiError('validation_failed', 'the service is not in this environment', { field: 'body.env_id' });
  }
  const after = incidentObject({ envId: place.envId, serviceEnvIds }, companyEnvIds);
  const change = { before: 'new', after } as const;
  if (ctx.member !== null) {
    if (canChange(ctx.member, 'incidents.create', change, companyEnvIds)) return ctx.member.userId;
  } else {
    const token = tokenAccessOf(ctx, access);
    if (token !== null && tokenCanChange(token.token, TOKEN_SCOPE, 'incidents.create', ctx.now.getTime(), change, companyEnvIds, token.creator)) return token.tokenId;
  }
  if (isLimited(ctx)) throw scopeDenied();
  throw new ApiError('forbidden', 'your role does not allow this');
}

/** The user an incident column names (acked_by): refused clearly when an API token's creator is no longer a member. */
export function userOf(actor: Actor): string {
  if (actor.userId === null) throw new ApiError('forbidden', 'the creator of this API token is no longer a member of the company');
  return actor.userId;
}
