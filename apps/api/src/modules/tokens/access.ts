// A token and the CURRENT membership of its creator, read from the database. The authenticator reads them for every call (Q-39: a
// token never has a right its creator lost), and a handler that changes an object for a token reads them again in the transaction
// of the change, with a lock, for `tokenCanChange` / `tokenObjectView` of core/config:
//
//   const access = await loadTokenAccess(ctx.tenant!, ctx.principal, 'share');
//   if (!tokenCanChange(access.token, 'deploys:write', 'deploys.mark', ctx.now.getTime(), change, companyEnvIds, access.creator)) ...
import { type MemberRecord, type TokenSubject, tokenRights, type TokenRights } from '@dozor/core/config';
import { Op, type TenantScope } from '@dozor/database/client';
import { type EnvScope, loadMember, type RowLock, toEnvScope } from '@dozor/database/models/core';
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

/**
 * A token as `readTokenAccess` / `loadTokenAccess` read it: also the user id of its creator (T-248), so that no other module reads
 * api_tokens.created_by. Set exactly when `creator` is: the user whose membership was read (and locked, for a locking read); null when
 * the creator left or is not a member. A separate type so that a stand-in built for the rights alone (deploys tests) stays a TokenAccess.
 */
export interface LoadedTokenAccess extends TokenAccess {
  readonly creatorId: string | null;
}

type Scope = Pick<TenantScope<ApiModels>, 'models' | 'transaction'>;

const ATTRIBUTES = ['id', 'scopes', 'scopeKind', 'envScope', 'createdBy', 'expiresAt', 'lastUsedAt'] as const;

/**
 * The token of this id in the company of the scope with its creator, or null when there is no such token (revoked).
 *
 * Lock order: the membership of the creator BEFORE the token row. Removing a member locks the membership FOR UPDATE, and
 * `ON DELETE SET NULL` then updates api_tokens.created_by; a reader that held the token FOR SHARE and waited for the membership
 * would deadlock with it (40P01). So a locking read finds the creator without a lock, locks the membership, then locks the token
 * and reads created_by again (it is null when the creator left meanwhile).
 */
export async function readTokenAccess(scope: Scope, tokenId: string, lock: RowLock): Promise<LoadedTokenAccess | null> {
  const { models, transaction } = scope;
  const find = (locked: boolean) =>
    models.ApiToken.findOne({
      where: { id: tokenId },
      attributes: [...ATTRIBUTES],
      transaction,
      ...(locked ? { lock: lock === 'share' ? transaction.LOCK.SHARE : transaction.LOCK.UPDATE } : {}),
    });
  let row = await find(false);
  if (row === null) return null;
  let creator = row.createdBy === null ? null : await loadMember(scope, row.createdBy, lock);
  if (lock !== 'none') {
    const before = row.createdBy;
    row = await find(true);
    if (row === null) return null;
    // created_by changed between the two reads (today it can only become NULL: the creator left, the grant allows no other update):
    // no creator, so the lock order stays safe if the grant ever widens.
    if (row.createdBy !== before) creator = null;
  }
  const archived = await archivedEnvIds(scope);
  return {
    tokenId: row.id,
    token: { scopes: [...row.scopes], envScope: withoutArchived(toEnvScope(row), archived), expiresAt: row.expiresAt === null ? null : row.expiresAt.getTime() },
    creator: creator === null ? null : { role: creator.role, envScope: withoutArchived(creator.envScope, archived) },
    creatorId: creator === null ? null : creator.userId,
    expiresAt: row.expiresAt,
    lastUsedAt: row.lastUsedAt,
  };
}

/**
 * The archived environments of the company (Q-65, T-177). Read without a lock: an archive that commits after this read is ordered after
 * the request, as for every other reader. Lower case, as ids are compared everywhere. Only a row with an archive date counts: a row
 * read without the column (a stand-in of another module's tests, as in alerting settings-store) is live, never "archived".
 */
export async function archivedEnvIds(scope: Scope): Promise<ReadonlySet<string>> {
  const rows = await scope.models.Environment.findAll({ attributes: ['id', 'archivedAt'], where: { archivedAt: { [Op.ne]: null } }, transaction: scope.transaction });
  return new Set(rows.filter((row) => row.archivedAt instanceof Date).map((row) => row.id.toLowerCase()));
}

/**
 * A stored scope without its archived environments: they grant nothing while archived and are back after a restore (the row keeps them
 * until the janitor of the worker strips them after 30 days). Only ever narrows: null (every environment) stays null, and a list that
 * named only archived environments becomes empty, which grants nothing (never every environment).
 */
export function withoutArchived(envScope: EnvScope, archived: ReadonlySet<string>): EnvScope {
  if (envScope === null || archived.size === 0) return envScope;
  return envScope.filter((id) => !archived.has(id.toLowerCase()));
}

/** What the token may do now: the intersection of what it was issued with and the current rights of its creator (core). */
export function currentRights(access: TokenAccess): TokenRights {
  return tokenRights(access.token, access.creator);
}

/**
 * For a handler: the token of the request read again in the transaction of the request (`share` for a change), so that a creator
 * demoted between the authentication and the change is seen. A token revoked meanwhile is refused. With a lock, call it before the
 * row of the object of the change is locked (company, then membership and token, then the object: incidents/lock.ts, T-248).
 */
export async function loadTokenAccess(tenant: Scope, principal: Principal, lock: RowLock): Promise<LoadedTokenAccess> {
  if (principal.kind !== 'token') throw new ApiError('forbidden', 'not an API token');
  const access = await readTokenAccess(tenant, principal.tokenId, lock);
  if (access === null) throw new ApiError('token_invalid', 'the API token is not valid');
  return access;
}
