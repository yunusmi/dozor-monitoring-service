// Who sees and changes a service: a member (ctx.member) or an API token with `services:write` (ctx.principal). Both go through core:
// viewScope / tokenViewScope for a list, objectView / tokenObjectView for one object, canChange / tokenCanChange for every change,
// with the environments of the company read in the transaction of the request.
import {
  canChange,
  type ChangedObject,
  type ObjectChange,
  type ObjectView,
  objectView,
  tokenCanChange,
} from '@dozor/core/config';
import { ApiError, FoundationError, type RequestContext, tokenViewScope, viewScope } from '../../app/index.ts';
import { loadTokenAccess } from '../tokens/access.ts';
import type { StoredService, Tenant } from './store.ts';

const TOKEN_SCOPE = 'services:write';

export const notFound = (): ApiError => new ApiError('not_found', 'no such service');
export const scopeDenied = (): ApiError => new ApiError('env_scope_denied', 'not allowed with access limited to some environments');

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
 * What the caller sees of a service (Q-51): `envIds` are the only environments whose data may be shown. A token: core shows nothing to
 * `services:write` (`tokenObjectView`, writes do not imply reads, Q-58 open), yet the contract lets such a token list services; the
 * single object follows the list, with the same rule as for a person over the environments of the token as the pipeline read it
 * again in this transaction (T-165, already narrowed to its creator).
 */
export function serviceView(ctx: RequestContext, service: StoredService, companyEnvIds: readonly string[]): ObjectView {
  const object = { kind: 'service', envIds: envIdsOf(service) } as const;
  if (ctx.member !== null) return objectView(ctx.member, object, companyEnvIds);
  if (ctx.principal.kind === 'token') return objectView({ role: 'viewer', envScope: ctx.principal.envScope }, object, companyEnvIds);
  return { visible: false, envIds: [] };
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

/**
 * A stored service the caller is about to change: a 404 when the caller does not see it (as if it did not exist), so a limited caller
 * learns nothing about services outside its environments.
 */
export function assertSees(ctx: RequestContext, service: StoredService | null, companyEnvIds: readonly string[]): StoredService {
  if (service === null) throw notFound();
  const view = serviceView(ctx, service, companyEnvIds);
  if (!view.visible) throw notFound();
  return service;
}
