// Who sees and changes a service: a member (ctx.member) or an API token (ctx.principal). Both go through core: viewScope /
// tokenViewScope for a list, objectView / tokenObjectView for one object, canChange / tokenCanChange for every change, with the
// environments of the company read in the transaction of the request. A token sees a service through the scope of the route it calls:
// `services:write` on the routes of this module, `checks:write` on the routes of the checks module that name a service.
import {
  canChange,
  type ChangedObject,
  type ObjectChange,
  type ObjectView,
  objectView,
  tokenCanChange,
  tokenObjectView,
} from '@dozor/core/config';
import { ApiError, FoundationError, type RequestContext, tokenViewScope, viewScope } from '../../app/index.ts';
import { loadTokenAccess } from '../tokens/access.ts';
import type { StoredService, Tenant } from './store.ts';

const TOKEN_SCOPE = 'services:write';

/**
 * The token scope of the route a service is seen through. `services:write`: the routes of this module (Q-58, owner 2026-12-24: such a
 * token reads the services it may write, within its environments). `checks:write`: the routes of the checks module that name the
 * service of a check (list and create the checks of a service; POST /checks/test, which takes people only today).
 */
export type ServiceRouteScope = 'services:write' | 'checks:write';

export const notFound = (): ApiError => new ApiError('not_found', 'no such service');
export const scopeDenied = (): ApiError => new ApiError('env_scope_denied', 'not allowed with access limited to some environments');

const NOT_VISIBLE: ObjectView = Object.freeze({ visible: false, envIds: Object.freeze([]) });

/** The tenant of a company route. */
export function tenantOf(ctx: RequestContext): Tenant {
  if (ctx.tenant === null) throw new FoundationError('a company route runs in a tenant scope');
  return ctx.tenant;
}

/**
 * The environments whose data a viewing route (`services.view`) may show: null for a caller of every environment, else the existing
 * ones of its scope (never empty: `env_scope_denied`). Asks the foundation for the caller itself, as the pipeline demands.
 */
export function listScope(ctx: RequestContext, companyEnvIds: readonly string[]): readonly string[] | null {
  if (ctx.action === null) throw new FoundationError('a viewing route names its action');
  if (ctx.member !== null) return viewScope(ctx.member, ctx.action, companyEnvIds);
  if (ctx.principal.kind === 'token') return tokenViewScope(ctx.principal, ctx.action, companyEnvIds);
  throw new ApiError('forbidden', 'not a member of the company');
}

/** The environments of a service as core sees them: every row of service_envs, also a switched off one. */
export const envIdsOf = (service: StoredService): string[] => service.envs.map((env) => env.envId);

/**
 * What the caller sees of a service (Q-51): `envIds` are the only environments whose data may be shown. A member: objectView. A token:
 * the token and the CURRENT membership of its creator read again in this transaction (`loadTokenAccess`), then `tokenObjectView` with
 * the scope of the route (`services:write` here, `checks:write` on the checks routes, T-481): an expired token, a token without that
 * scope, one whose creator lost the role or the environment sees nothing. Anybody else: nothing. The pipeline lets onto a route only a
 * token with its scope, so a checks:write token never reads a service through the routes of this module.
 */
export async function serviceView(ctx: RequestContext, tenant: Tenant, service: StoredService, companyEnvIds: readonly string[], via: ServiceRouteScope): Promise<ObjectView> {
  const object = { kind: 'service', envIds: envIdsOf(service) } as const;
  if (ctx.member !== null) return objectView(ctx.member, object, companyEnvIds);
  if (ctx.principal.kind !== 'token' || (via !== TOKEN_SCOPE && via !== 'checks:write')) return NOT_VISIBLE;
  // No lock of its own: a change route holds the token and the membership with the share lock of the pipeline already (T-165).
  const access = await loadTokenAccess(tenant, ctx.principal, 'none');
  return tokenObjectView(access.token, via, ctx.now.getTime(), object, companyEnvIds, access.creator);
}

/**
 * A service as canChange takes it: its environments and the own environments of its checks, read in the transaction that writes the
 * change. Environments that no longer exist or are archived (Q-65) grant nothing and are left out of both lists (the rows keep them:
 * a restore brings them back as they were).
 */
export function changedService(envIds: readonly string[], checkEnvIds: readonly string[], companyEnvIds: readonly string[]): ChangedObject {
  const company = new Set(companyEnvIds);
  return { kind: 'service', envIds: envIds.filter((id) => company.has(id)), checkEnvIds: checkEnvIds.filter((id) => company.has(id)) };
}

function isLimited(ctx: RequestContext): boolean {
  if (ctx.member !== null) return ctx.member.envScope !== null;
  return ctx.principal.kind === 'token' && ctx.principal.envScope !== null;
}

/**
 * Every change of a service: canChange for a member, tokenCanChange for a token (read again with a share lock). Refused: a limited
 * caller gets `env_scope_denied`; an unlimited one only reaches this with a change that would leave the service out of step.
 */
export async function assertMayChange(ctx: RequestContext, tenant: Tenant, change: ObjectChange, companyEnvIds: readonly string[]): Promise<void> {
  let allowed = false;
  if (ctx.member !== null) allowed = canChange(ctx.member, 'services.manage', change, companyEnvIds);
  else if (ctx.principal.kind === 'token') {
    // The token with its creator, as tokenCanChange needs them; read with the lock order of T-165 (membership, then token), under the
    // share lock the pipeline already holds for this change.
    const access = await loadTokenAccess(tenant, ctx.principal, 'share');
    allowed = tokenCanChange(access.token, TOKEN_SCOPE, 'services.manage', ctx.now.getTime(), change, companyEnvIds, access.creator);
  }
  if (allowed) return;
  if (isLimited(ctx)) throw scopeDenied();
  if (ctx.member === null && ctx.principal.kind !== 'token') throw new ApiError('forbidden', 'not a member of the company');
  throw new ApiError('invalid_state', 'the change would leave the service out of step with its checks or environments');
}

/** A stored service the caller sees, with what it sees of it. */
export interface SeenService {
  readonly service: StoredService;
  readonly view: ObjectView;
}

/**
 * A stored service the caller is about to read or change: a 404 when the caller does not see it (as if it did not exist), so a limited
 * caller learns nothing about services outside its environments. `via` is the token scope of the route (see ServiceRouteScope).
 */
export async function seeService(
  ctx: RequestContext,
  tenant: Tenant,
  service: StoredService | null,
  companyEnvIds: readonly string[],
  via: ServiceRouteScope,
): Promise<SeenService> {
  if (service === null) throw notFound();
  const view = await serviceView(ctx, tenant, service, companyEnvIds, via);
  if (!view.visible) throw notFound();
  return { service, view };
}

/** `seeService` for a caller that needs only the service. */
export async function assertSees(
  ctx: RequestContext,
  tenant: Tenant,
  service: StoredService | null,
  companyEnvIds: readonly string[],
  via: ServiceRouteScope,
): Promise<StoredService> {
  return (await seeService(ctx, tenant, service, companyEnvIds, via)).service;
}
