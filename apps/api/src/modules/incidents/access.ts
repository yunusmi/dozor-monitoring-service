// Who sees and changes an incident (Q-51, T-147): a member (ctx.member, also the person of a push/Telegram action token) or an API token
// (ctx.principal). Both go through core with the environments of the company read in the transaction of the request: viewScope /
// tokenViewScope for a list, objectView for one incident (404 when not visible), canChange / tokenCanChange for every change with the
// stored incident read and locked in the same transaction. The same pattern as the checks and services modules.
import { canChange, type ChangedObject, type ObjectView, objectView, tokenCanChange } from '@dozor/core/config';
import { ApiError, FoundationError, type RequestContext, tokenViewScope, viewScope } from '../../app/index.ts';
import { loadTokenAccess } from '../tokens/access.ts';
import type { Query } from './escalate.ts';

const TOKEN_SCOPE = 'incidents:write';

export type IncidentAction = 'incidents.ack' | 'incidents.escalate' | 'incidents.resolve' | 'incidents.note' | 'postmortems.manage';

export const incidentNotFound = (): ApiError => new ApiError('not_found', 'no such incident');
const scopeDenied = (): ApiError => new ApiError('env_scope_denied', 'not allowed with access limited to some environments');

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
 *    created it, while still a member (orchestrator interim until Q-100 is answered); null when the creator left.
 */
export interface Actor {
  readonly eventActorId: string;
  readonly userId: string | null;
}

/** A limited caller none of whose environments still exists: refused before any incident is looked at (as on the viewing routes). */
export function assertScopeAlive(ctx: RequestContext, companyEnvIds: readonly string[]): void {
  const scope = ctx.member !== null ? ctx.member.envScope : ctx.principal.kind === 'token' ? ctx.principal.envScope : null;
  if (scope !== null && !scope.some((id) => companyEnvIds.includes(id))) throw scopeDenied();
}

/**
 * Every change of a stored incident (an update in core's terms: before and after are the same incident, nothing moves it). A token is
 * read again with a share lock. Refused: a limited caller gets `env_scope_denied`; an unlimited one `forbidden` (its role, or the
 * rights of the creator of a token), or `invalid_state` when the environment of the incident is archived or gone (Q-65).
 */
export async function assertMayChange(ctx: RequestContext, action: IncidentAction, place: IncidentPlace, companyEnvIds: readonly string[]): Promise<Actor> {
  const object = incidentObject(place, companyEnvIds);
  const change = { before: object, after: object };
  let actor: Actor | null = null;
  if (ctx.member !== null) {
    if (canChange(ctx.member, action, change, companyEnvIds)) actor = { eventActorId: ctx.member.userId, userId: ctx.member.userId };
  } else if (ctx.principal.kind === 'token' && ctx.tenant !== null) {
    const access = await loadTokenAccess(ctx.tenant, ctx.principal, 'share');
    if (tokenCanChange(access.token, TOKEN_SCOPE, action, ctx.now.getTime(), change, companyEnvIds, access.creator)) {
      // The membership of the creator is share-locked by loadTokenAccess: it stays while this transaction runs.
      const rows = await ctx.tenant.query('SELECT created_by FROM api_tokens WHERE org_id = $1 AND id = $2', [ctx.tenant.orgId, access.tokenId]);
      const createdBy = rows[0]?.['created_by'];
      actor = { eventActorId: access.tokenId, userId: access.creator !== null && typeof createdBy === 'string' ? createdBy : null };
    }
  }
  if (actor !== null) return actor;
  if (isLimited(ctx)) throw scopeDenied();
  if (ctx.member === null && ctx.principal.kind !== 'token') throw new ApiError('forbidden', 'not a member of the company');
  if (companyEnvIds.includes(place.envId)) throw new ApiError('forbidden', 'your role does not allow this');
  throw new ApiError('invalid_state', 'the environment of this incident is archived');
}

/** The user an incident column names (acked_by): refused clearly when an API token's creator is no longer a member. */
export function userOf(actor: Actor): string {
  if (actor.userId === null) throw new ApiError('forbidden', 'the creator of this API token is no longer a member of the company');
  return actor.userId;
}
