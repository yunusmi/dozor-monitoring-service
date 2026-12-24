// The locks of a change of one stored incident (ack, resolve, escalate, note, snooze, postmortem; the status page update takes the same
// first three through lockForChange), in ONE order (T-248, review of T-055):
//   1. the company row FOR KEY SHARE;
//   2. an API token: the membership of its creator, then the token row, FOR SHARE (tokens/access.ts; a member's membership was
//      share-locked by the pipeline before the handler ran);
//   3. the incident row FOR NO KEY UPDATE (waiting, never SKIP LOCKED); then, for a resolve, its absorbed incidents in id order.
// The removal of a member takes the company row (NO KEY UPDATE, no conflict with KEY SHARE), the membership FOR UPDATE, and its
// ON DELETE SET NULL then updates the token (created_by) and every incident the member acked (acked_by): so a change waits for the
// membership BEFORE it holds an incident, never the other way round (a deadlock: incidents.integration.ts, lock.test.ts).
import type { Incident } from '@dozor/core/incidents';
import type { RequestContext } from '../../app/index.ts';
import { invalidActionToken, type PushAction, useActionToken } from '../push/authenticator.ts';
import { companyEnvIds } from '../services/store.ts';
import type { LoadedTokenAccess } from '../tokens/access.ts';
import { type Actor, ALERTED_ACCESS_PARAMS, assertMayChange, assertOwnIncident, assertScopeAlive, callerTokenAccess, type IncidentAction, incidentNotFound, placeOf, sightOf } from './access.ts';
import { lockIncident, type LockedIncident, shareCompany } from './escalate.ts';
import { readIncident } from './reads.ts';
import type { Row } from './rows.ts';

type Tenant = NonNullable<RequestContext['tenant']>;

export interface Locked {
  readonly incident: Incident;
  readonly before: Row;
  readonly actor: Actor;
}

export interface IncidentLocks {
  /** The live environments of the company, read after the company row. */
  readonly envIds: readonly string[];
  /** The API token of the request with its creator (callerTokenAccess); null for any other caller. */
  readonly access: LoadedTokenAccess | null;
  readonly locked: LockedIncident;
}

/**
 * Steps 1 to 3 above for the incident `id` (lower case). A limited caller none of whose environments is live is refused before the
 * token or the incident is read; no company or no such incident is a 404. Seeing and the rights are the caller's next step.
 */
export async function lockForChange(ctx: RequestContext, tenant: Tenant, id: string): Promise<IncidentLocks> {
  if (!(await shareCompany(tenant.query, tenant.orgId))) throw incidentNotFound();
  const envIds = await companyEnvIds(tenant);
  assertScopeAlive(ctx, envIds);
  const access = await callerTokenAccess(ctx);
  const locked = await lockIncident(tenant.query, tenant.orgId, id);
  if (locked === null) throw incidentNotFound();
  return { envIds, access, locked };
}

/** lockForChange, then seeing (404) and changing (canChange / tokenCanChange) the stored incident; an action token is used up. */
export async function lockedForChange(
  ctx: RequestContext,
  tenant: Tenant,
  /** The incident of the path, lower case. */
  id: string,
  action: IncidentAction,
  /** The action a push/Telegram token must be made for on this route; null: the route never takes one (refused, fail closed). */
  pushAction: PushAction | null,
): Promise<Locked> {
  assertOwnIncident(ctx, id);
  if (ctx.principal.kind === 'action_token' && pushAction === null) throw invalidActionToken();
  const { envIds, access, locked } = await lockForChange(ctx, tenant, id);
  const before = await readIncident(tenant.query, tenant.orgId, id);
  if (before === null) throw incidentNotFound();
  const place = await placeOf(tenant.query, tenant.orgId, locked.incident.envId, locked.incident.rootServiceId);
  // The person paged about the incident sees it even outside their environments (T-471); read after the incident lock, without a lock.
  const sight = await sightOf(ctx, tenant.query, tenant.orgId, locked.incident.id, place, envIds, ALERTED_ACCESS_PARAMS);
  if (!sight.visible) throw incidentNotFound();
  const actor = assertMayChange(ctx, action, place, envIds, access, sight.alerted);
  // A push/Telegram action token is used up here, in this transaction, after the incident lock (a second request with the same token
  // waits for it, then finds the token used): a refusal after this point (409, a fault) rolls it back with the action (T-239).
  if (ctx.principal.kind === 'action_token' && pushAction !== null) await useActionToken(tenant.query, tenant.orgId, ctx.principal, pushAction);
  return { incident: locked.incident, before, actor };
}
