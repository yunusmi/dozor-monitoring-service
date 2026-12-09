// Who records a deploy and whether they may (pure, no I/O). Deny by default: anything that is not a member with a role or an API token
// with `deploys:write` is refused, and every allowed answer comes from core (`objectView`, `canChange` of `deploys.mark`).
import { canChange, type ObjectChange, objectView, type Subject, tokenCanChange } from '@dozor/core/config';
import { ApiError, type Member, type Principal } from '../../app/index.ts';
import { currentRights, type TokenAccess } from '../tokens/access.ts';

/** The most a stamped `deployed_by` may hold (the contract and the column: 200 characters). */
export const DEPLOYED_BY_MAX = 200;

export type DeployCaller =
  | { readonly kind: 'member'; readonly userId: string; readonly subject: Subject }
  /**
   * `deployed_by` of a token is what CI says (the contract). `access` is the token and its creator read again in the transaction of
   * the request (tokens module, `loadTokenAccess` with a share lock); `subject` is an engineer with the token's current environments,
   * used only to order the refusals, the decision is `tokenCanChange`.
   */
  | { readonly kind: 'token'; readonly tokenId: string; readonly subject: Subject; readonly access: TokenAccess };

/** The caller of POST /deploys. Deny by default: a person needs the membership of the request, a token `deploys:write` now. */
export function deployCaller(principal: Principal, member: Member | null, access: TokenAccess | null): DeployCaller {
  if (principal.kind === 'user' && member !== null && member.userId === principal.userId) {
    return { kind: 'member', userId: member.userId, subject: { role: member.role, envScope: member.envScope } };
  }
  if (principal.kind === 'token' && access !== null && access.tokenId === principal.tokenId) {
    const rights = currentRights(access);
    if (!rights.scopes.includes('deploys:write')) throw new ApiError('insufficient_scope', 'the token has no scope for this call');
    return { kind: 'token', tokenId: access.tokenId, subject: { role: 'engineer', envScope: rights.envScope }, access };
  }
  throw new ApiError('forbidden', 'not allowed');
}

export interface DeployTarget {
  readonly envId: string;
  /** Every environment of the service (all rows of service_envs, the disabled ones too). */
  readonly serviceEnvIds: readonly string[];
  /** The live environments of the company of the request: an archived one is not among them (Q-65, deploys/module.ts liveEnvIds). */
  readonly companyEnvIds: readonly string[];
}

/** Q-51: a service is seen by whoever has one of its environments in scope (core `objectView`, which counts `companyEnvIds` only). */
export function seesService(subject: Subject, serviceEnvIds: readonly string[], companyEnvIds: readonly string[]): boolean {
  return objectView(subject, { kind: 'service', envIds: serviceEnvIds }, companyEnvIds).visible;
}

export type DeployDecision = 'allowed' | 'service_not_visible' | 'env_out_of_scope' | 'env_not_found' | 'service_not_in_env' | 'denied';

/**
 * In this order, so that a limited caller learns nothing about what lies outside their environments:
 * 1. a service the caller cannot see is answered like one that does not exist;
 * 2. an environment outside a limited scope is refused before anything is said about the service there;
 * 3. an environment that is not a live environment of the company (archived, gone, another company's) is answered as deploys/module.ts
 *    answers one it does not find: `env_out_of_scope` to a limited caller (also when the scope names it), `env_not_found` to a caller
 *    of every environment. An archived environment grants nothing (Q-65, T-238);
 * 4. a deploy of a service in an environment it is not in is a client error;
 * 5. core decides (`deploys.mark`, before `new`, after the deploy).
 * The environments of the service are taken within `companyEnvIds` only: an archived one of the service neither counts for its place
 * nor makes core refuse the deploy as one outside the company.
 */
export function decideDeploy(caller: DeployCaller, target: DeployTarget, now: number): DeployDecision {
  const { subject } = caller;
  const live = new Set(target.companyEnvIds);
  const serviceEnvIds = target.serviceEnvIds.filter((id) => live.has(id));
  if (!seesService(subject, serviceEnvIds, target.companyEnvIds)) return 'service_not_visible';
  if (subject.envScope !== null && !subject.envScope.includes(target.envId)) return 'env_out_of_scope';
  if (!live.has(target.envId)) return subject.envScope === null ? 'env_not_found' : 'env_out_of_scope';
  if (!serviceEnvIds.includes(target.envId)) return 'service_not_in_env';
  const change: ObjectChange = { before: 'new', after: { kind: 'deploy', envIds: [target.envId], serviceEnvIds } };
  const allowed =
    caller.kind === 'member'
      ? canChange(subject, 'deploys.mark', change, target.companyEnvIds)
      : tokenCanChange(caller.access.token, 'deploys:write', 'deploys.mark', now, change, target.companyEnvIds, caller.access.creator);
  return allowed ? 'allowed' : 'denied';
}

/** The answer of the API to a refusal; the messages never carry a value of the request. */
export function refusal(decision: Exclude<DeployDecision, 'allowed'>): ApiError {
  switch (decision) {
    case 'service_not_visible':
      return new ApiError('not_found', 'no such service', { field: 'body.service' });
    case 'env_out_of_scope':
      return new ApiError('env_scope_denied', 'not allowed with access limited to some environments', { field: 'body.env' });
    case 'env_not_found':
      // The answer of deploys/module.ts to an environment it does not find (findEnv leaves archived ones out).
      return new ApiError('not_found', 'no such environment', { field: 'body.env' });
    case 'service_not_in_env':
      return new ApiError('validation_failed', 'the service is not in this environment', { field: 'body.env' });
    default:
      return new ApiError('forbidden', 'not allowed');
  }
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join('').trimEnd();
}

/**
 * `deployed_by` of a person: the server writes who is signed in, the value of the request is ignored (T-081 review). The display
 * name, or the address when the account has none.
 */
export function stampedBy(user: { readonly name: string | null; readonly email: string }): string {
  const name = user.name?.trim() ?? '';
  return clip(name === '' ? user.email.trim() : name, DEPLOYED_BY_MAX);
}
