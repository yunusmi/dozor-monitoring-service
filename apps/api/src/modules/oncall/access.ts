// Who may do what here. Schedules and escalation policies are company-wide objects (Q-51 (3)): every member may VIEW them, also a member
// limited to some environments (`schedules.view`, `policies.view`, reach `shown`), and only an engineer or above of every environment
// may change them (`schedules.manage`, `policies.manage`, reach `company`: the foundation refuses a limited member before the handler).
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
