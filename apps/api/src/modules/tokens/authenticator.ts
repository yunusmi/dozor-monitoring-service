// `Authorization: Bearer dz_ci_...` (also dz_tf_, dz_rd_): the API token of a company. The value is checked for form and checksum
// without the database, found by its SHA-256 (only the hash is stored), and then read with the CURRENT membership of its creator in
// the company of the token. The principal carries the intersection (Q-39, `tokenRights` of core): a creator who was demoted, limited
// to fewer environments or left takes those rights from the token at the next call. A creator who left gives no scope at all, and
// the guard answers insufficient_scope. Deny by default: anything unknown, revoked or expired is refused, never passed on.
import { Inject, Injectable } from '@nestjs/common';
import { parseToken } from '@dozor/crypto/tokens';
import { findApiTokenByHash } from '@dozor/database/models/core';
import type { TenantScope } from '@dozor/database/client';
import type { RowLock } from '@dozor/database/models/core';
import { type ApiDatabase, type ApiModels, ApiError, type AuthRequest, type Authenticator, CLOCK, type Clock, DATABASE, type Principal } from '../../app/index.ts';
import { currentRights, loadTokenAccess, readTokenAccess } from './access.ts';
import { API_TOKEN_KINDS, apiTokenOf, shouldTouch } from './rights.ts';

const invalid = (): ApiError => new ApiError('token_invalid', 'the API token is not valid');

@Injectable()
export class ApiTokenAuthenticator implements Authenticator {
  readonly kind = 'api_token' as const;

  constructor(
    @Inject(DATABASE) private readonly database: ApiDatabase,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async authenticate(request: AuthRequest): Promise<Principal | null> {
    const value = apiTokenOf(request.headers.authorization);
    if (value === null) return null;
    const parsed = parseToken(value, ...API_TOKEN_KINDS);
    if (parsed === null) throw invalid();
    const hit = await findApiTokenByHash(this.database, parsed.hash);
    if (hit === null) throw invalid();
    const now = this.clock();
    return this.database.tenant(hit.orgId, async (scope) => {
      const access = await readTokenAccess(scope, hit.apiTokenId, 'none');
      // Revoked between the lookup and now.
      if (access === null) throw invalid();
      if (access.expiresAt !== null && now.getTime() >= access.expiresAt.getTime()) throw new ApiError('token_expired', 'the API token has expired');
      const rights = currentRights(access);
      if (shouldTouch(access.lastUsedAt, now)) {
        const [updated] = await scope.models.ApiToken.update({ lastUsedAt: now }, { where: { id: access.tokenId }, transaction: scope.transaction });
        // Revoked between the read and the write.
        if (updated !== 1) throw invalid();
      }
      return { kind: 'token', tokenId: access.tokenId, orgId: scope.orgId, scopes: [...rights.scopes], envScope: rights.envScope === null ? null : [...rights.envScope] };
    });
  }

  /**
   * The token read again in the transaction of the request, with `lock`, as the pipeline asks for every token request. Resolves
   * to the principal with the CURRENT rights; a token revoked or expired meanwhile is refused (the pipeline turns it into the error).
   */
  async reread(tenant: TenantScope<ApiModels>, principal: Principal, lock: RowLock): Promise<Principal> {
    const access = await loadTokenAccess(tenant, principal, lock);
    if (access.expiresAt !== null && this.clock().getTime() >= access.expiresAt.getTime()) throw new ApiError('token_expired', 'the API token has expired');
    const rights = currentRights(access);
    return { kind: 'token', tokenId: access.tokenId, orgId: tenant.orgId, scopes: [...rights.scopes], envScope: rights.envScope === null ? null : [...rights.envScope] };
  }
}
