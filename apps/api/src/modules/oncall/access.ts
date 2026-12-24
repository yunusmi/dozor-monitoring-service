// Who may do what here. Schedules and escalation policies are company-wide objects (Q-51 (3)): every member may VIEW them, also a member
// limited to some environments (`schedules.view`, `policies.view`, reach `shown`), and only an engineer or above of every environment
// may change them (`schedules.manage`, `policies.manage`, reach `company`: the foundation refuses a limited member before the handler).
// The answer to a swap is the exception (`swaps.accept`, reach `self`, Q-58, T-469): the person asked accepts or declines, also a
// limited engineer; `refuseLimitedOutsider` keeps every other limited member out.
// Every route is for a signed-in person (session or bearer); an API token never reaches them (USER auth of the contract).
import { ApiError, type Member, type RequestContext, viewScope } from '../../app/index.ts';
import type { OnCallStore, Tenant } from './store.ts';

export function tenantOf(ctx: RequestContext): Tenant {
  if (ctx.tenant === null) throw new ApiError('forbidden', 'not allowed');
  return ctx.tenant;
}

export function memberOf(ctx: RequestContext): Member {
  // Anything but a member is refused, never treated as unlimited.
  if (ctx.member === null) throw new ApiError('forbidden', 'not allowed');
  return ctx.member;
}

/**
 * A viewing route (reach `shown`): the foundation's `viewScope` for the member itself (the pipeline checks it was asked for a limited
 * member). It refuses a member none of whose environments exists. The answer: null for a member of every environment, else the
 * member's environments that exist (to narrow what names environments, the bindings of a policy).
 */
export async function viewed(ctx: RequestContext, store: OnCallStore, t: Tenant): Promise<readonly string[] | null> {
  const member = memberOf(ctx);
  if (ctx.action === null) throw new ApiError('forbidden', 'not allowed');
  // An unlimited member needs no environments: viewScope answers null for them without reading the list.
  return viewScope(member, ctx.action, member.envScope === null ? [] : await store.companyEnvIds(t));
}

export const notFound = (what: string): ApiError => new ApiError('not_found', `no such ${what}`);

/**
 * The answer to a swap (`swaps.accept`, reach `self`; Q-58, T-469): the foundation lets a member limited to some environments
 * through, because the person asked may answer whatever their environments. Anybody else limited is refused here exactly as the
 * foundation refused them before (`env_scope_denied`), for a request that does not exist too: a limited member learns nothing about
 * requests addressed to others, not even that one exists. `party` is the person who may act on the request (the person asked for
 * accept and decline, the one who asked for cancel), null when there is no such request. A member of every environment is not
 * judged here: core answers them (not_recipient, not_requester) and a missing request is a 404, as before.
 */
export function refuseLimitedOutsider(member: Member, party: string | null): void {
  if (member.envScope === null) return;
  if (party === null || party !== member.userId) throw new ApiError('env_scope_denied', 'not allowed with access limited to some environments');
}
