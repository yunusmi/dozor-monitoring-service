// Who sees and changes a check: a member (ctx.member) or an API token with `checks:write` (ctx.principal). Both go through core with
// the environments of the company read in the transaction of the request: objectView for one check, canChange / tokenCanChange for
// every change (`before` is the stored check with the stored environments of its service, read and locked in this transaction).
import { canChange, type ChangedObject, type ObjectChange, type ObjectView, objectView, tokenCanChange } from '@dozor/core/config';
import { ApiError, type RequestContext } from '../../app/index.ts';
import { loadTokenAccess } from '../tokens/access.ts';
import type { Tenant } from './store.ts';

const TOKEN_SCOPE = 'checks:write';

export const checkNotFound = (): ApiError => new ApiError('not_found', 'no such check');
export const serviceNotFound = (): ApiError => new ApiError('not_found', 'no such service');
const scopeDenied = (): ApiError => new ApiError('env_scope_denied', 'not allowed with access limited to some environments');

/** The environments of a service as core sees them: every row of service_envs, also a switched off one. Never null. */
export const serviceEnvIdsOf = (service: { readonly envs: readonly { readonly envId: string }[] }): string[] => service.envs.map((env) => env.envId);

/**
 * A check as core takes it. Environments that no longer exist or are archived (Q-65) grant nothing and are left out of both lists
 * (the row keeps them: a restore brings them back as they were). An own list that loses every environment stays a list (empty):
 * it is not widened to "those of the service".
 */
export function checkObject(envIds: readonly string[] | null, serviceEnvIds: readonly string[], companyEnvIds: readonly string[]): ChangedObject & { kind: 'check' } {
  const company = new Set(companyEnvIds);
  return {
    kind: 'check',
    envIds: envIds === null ? null : envIds.filter((id) => company.has(id)),
    serviceEnvIds: serviceEnvIds.filter((id) => company.has(id)),
  };
}

/**
 * What the caller sees of a check (Q-51): `envIds` are the only environments whose data may be shown. A token: core shows nothing to
 * `checks:write` (`tokenObjectView`, writes do not imply reads, Q-58 open), yet the contract lets such a token list checks; as for
 * services (DECISIONS 2026-12-04, interim until T-178) the token sees what a viewer with its environments (as the pipeline read them
 * again in this transaction) would see. `companyEnvIds` are the live environments of the company (services/store.ts companyEnvIds):
 * the object goes through `checkObject`, so an archived or gone environment of the check or its service shows nothing and makes
 * nothing visible, whatever the caller's scope names (Q-65, T-238).
 */
export function checkView(ctx: RequestContext, envIds: readonly string[] | null, serviceEnvIds: readonly string[], companyEnvIds: readonly string[]): ObjectView {
  const object = checkObject(envIds, serviceEnvIds, companyEnvIds);
  if (ctx.member !== null) return objectView(ctx.member, object, companyEnvIds);
  if (ctx.principal.kind === 'token') return objectView({ role: 'viewer', envScope: ctx.principal.envScope }, object, companyEnvIds);
  return { visible: false, envIds: [] };
}

function isLimited(ctx: RequestContext): boolean {
  if (ctx.member !== null) return ctx.member.envScope !== null;
  return ctx.principal.kind === 'token' && ctx.principal.envScope !== null;
}

/**
 * Every change of a check (`checks.manage`) and every test run (`checks.test`, create-shaped: `before: 'new'`). A token only ever
 * manages (the test route takes people only); it is read again with a share lock. Refused: a limited caller gets `env_scope_denied`;
 * an unlimited one only reaches this with a change that would leave the check outside its service.
 */
export async function assertMayChangeCheck(
  ctx: RequestContext,
  tenant: Tenant,
  action: 'checks.manage' | 'checks.test',
  change: ObjectChange,
  companyEnvIds: readonly string[],
): Promise<void> {
  let allowed = false;
  if (ctx.member !== null) allowed = canChange(ctx.member, action, change, companyEnvIds);
  else if (ctx.principal.kind === 'token' && action === 'checks.manage') {
    // The lock order of T-165 (membership, then token), under the share lock the pipeline already holds for this change.
    const access = await loadTokenAccess(tenant, ctx.principal, 'share');
    allowed = tokenCanChange(access.token, TOKEN_SCOPE, action, ctx.now.getTime(), change, companyEnvIds, access.creator);
  }
  if (allowed) return;
  if (isLimited(ctx)) throw scopeDenied();
  if (ctx.member === null && ctx.principal.kind !== 'token') throw new ApiError('forbidden', 'not a member of the company');
  throw new ApiError('validation_failed', 'the environments of the check must be environments of its service', { field: 'body.env_ids' });
}

/** The scope of a person or a token limited to some environments; null for every environment. */
export function callerScope(ctx: RequestContext): readonly string[] | null {
  if (ctx.member !== null) return ctx.member.envScope;
  if (ctx.principal.kind === 'token') return ctx.principal.envScope;
  return [];
}
