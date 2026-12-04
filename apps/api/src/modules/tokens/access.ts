// A token and the CURRENT membership of its creator, read from the database. The authenticator reads them for every call (Q-39: a
// token never has a right its creator lost), and a handler that changes an object for a token reads them again in the transaction
// of the change, with a lock, for `tokenCanChange` / `tokenObjectView` of core/config:
//
//   const access = await loadTokenAccess(ctx.tenant!, ctx.principal, 'share');
//   if (!tokenCanChange(access.token, 'deploys:write', 'deploys.mark', ctx.now.getTime(), change, companyEnvIds, access.creator)) ...
import { type MemberRecord, type TokenSubject, tokenRights, type TokenRights } from '@dozor/core/config';
import type { TenantScope } from '@dozor/database/client';
import { loadMember, type RowLock, toEnvScope } from '@dozor/database/models/core';
import { ApiError, type ApiModels, type Principal } from '../../app/index.ts';

export interface TokenAccess {
  readonly tokenId: string;
  /** As issued (the row): scopes, environments, expiry in epoch milliseconds. */
  readonly token: TokenSubject;
  /** The membership of the creator now; null when the creator left (created_by is set to null) or is not a member. */
  readonly creator: MemberRecord | null;
  readonly expiresAt: Date | null;
  readonly lastUsedAt: Date | null;
}

type Scope = Pick<TenantScope<ApiModels>, 'models' | 'transaction'>;

/** The token of this id in the company of the scope with its creator, or null when there is no such token (revoked). */
export async function readTokenAccess(scope: Scope, tokenId: string, lock: RowLock): Promise<TokenAccess | null> {
  const { models, transaction } = scope;
  const lockOption = lock === 'none' ? {} : { lock: lock === 'share' ? transaction.LOCK.SHARE : transaction.LOCK.UPDATE };
  const row = await models.ApiToken.findOne({
    where: { id: tokenId },
    attributes: ['id', 'scopes', 'scopeKind', 'envScope', 'createdBy', 'expiresAt', 'lastUsedAt'],
    transaction,
    ...lockOption,
  });
  if (row === null) return null;
  const creator = row.createdBy === null ? null : await loadMember(scope, row.createdBy, lock);
  return {
    tokenId: row.id,
    token: { scopes: [...row.scopes], envScope: toEnvScope(row), expiresAt: row.expiresAt === null ? null : row.expiresAt.getTime() },
    creator: creator === null ? null : { role: creator.role, envScope: creator.envScope },
    expiresAt: row.expiresAt,
    lastUsedAt: row.lastUsedAt,
  };
}

/** What the token may do now: the intersection of what it was issued with and the current rights of its creator (core). */
export function currentRights(access: TokenAccess): TokenRights {
  return tokenRights(access.token, access.creator);
}

/**
 * For a handler: the token of the request read again in the transaction of the request (`share` for a change), so that a creator
 * demoted between the authentication and the change is seen. A token revoked meanwhile is refused.
 */
export async function loadTokenAccess(tenant: Scope, principal: Principal, lock: RowLock): Promise<TokenAccess> {
  if (principal.kind !== 'token') throw new ApiError('forbidden', 'not an API token');
  const access = await readTokenAccess(tenant, principal.tokenId, lock);
  if (access === null) throw new ApiError('token_invalid', 'the API token is not valid');
  return access;
}
