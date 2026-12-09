// T2 API tokens: list (without values), create (the value is shown once, storeResponse false in the contract), revoke. Who: owner
// and admin without a limited scope (`tokens.manage`, company-wide); the pipeline refuses everybody else before the handler runs.
import { Controller } from '@nestjs/common';
import { validateTokenGrant } from '@dozor/core/config';
import { orgsApiTokensCreate, orgsApiTokensList, orgsApiTokensRevoke } from '@dozor/contracts/orgs';
import { issueToken } from '@dozor/crypto/tokens';
import { fromEnvScope, toEnvScope } from '@dozor/database/models/core';
import { ApiError, Ctx, FoundationError, type RequestContext, Route } from '../../app/index.ts';
import { archivedEnvIds, withoutArchived } from './access.ts';
import { grantError, normaliseEnvScope, normaliseScopes, type StoredToken, tokenAudit, tokenKindFor, tokenView } from './rights.ts';

/** The contract lists at most this many tokens, so a company has at most this many: the 501st is refused. */
export const MAX_TOKENS = 500;

const LISTED = ['id', 'name', 'mask', 'scopes', 'scopeKind', 'envScope', 'createdBy', 'expiresAt', 'lastUsedAt'] as const;

interface TokenRow {
  readonly id: string;
  readonly name: string;
  readonly mask: string;
  readonly scopes: string[];
  readonly scopeKind: string;
  readonly envScope: string[];
  readonly createdBy: string | null;
  readonly expiresAt: Date | null;
  readonly lastUsedAt: Date | null;
}

function stored(row: TokenRow): StoredToken {
  return {
    id: row.id,
    name: row.name,
    mask: row.mask,
    scopes: row.scopes,
    envScope: toEnvScope(row),
    createdBy: row.createdBy,
    expiresAt: row.expiresAt,
    lastUsedAt: row.lastUsedAt,
  };
}

function tenantOf(ctx: RequestContext): NonNullable<RequestContext['tenant']> {
  if (ctx.tenant === null) throw new FoundationError('a company route runs in a tenant scope');
  return ctx.tenant;
}

@Controller()
export class TokensController {
  @Route(orgsApiTokensList)
  async list(@Ctx() ctx: RequestContext<typeof orgsApiTokensList>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { models, transaction } = tenant;
    const rows = await models.ApiToken.findAll({ attributes: [...LISTED], order: [['createdAt', 'DESC'], ['id', 'DESC']], limit: MAX_TOKENS, transaction });
    // An archived environment is hidden everywhere (Q-65): the list shows the environments the token can still use. The row keeps the
    // ids, so a restore shows them again.
    const archived = await archivedEnvIds(tenant);
    return rows.map((row) => {
      const token = stored(row);
      return tokenView({ ...token, envScope: withoutArchived(token.envScope, archived) });
    });
  }

  @Route(orgsApiTokensCreate)
  async create(@Ctx() ctx: RequestContext<typeof orgsApiTokensCreate>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { models, transaction, orgId } = tenant;
    const creator = ctx.member;
    if (creator === null) throw new ApiError('forbidden', 'only a member of the company creates tokens');
    // Creations of one company run one after another, so the count below cannot be passed by a concurrent request. FOR NO KEY UPDATE,
    // never FOR UPDATE: every request already holds FOR KEY SHARE on this row (the foreign keys of its idempotency_keys and audit_log
    // inserts), which FOR UPDATE waits for; two creates, or a create and a change of the creator's membership, would deadlock.
    await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
    if ((await models.ApiToken.count({ transaction })) >= MAX_TOKENS) {
      throw new ApiError('limit_reached', `a company has at most ${MAX_TOKENS} API tokens; revoke one first`);
    }
    const now = ctx.now.getTime();
    const scopes = normaliseScopes(ctx.body.scopes);
    const envScope = normaliseEnvScope(ctx.body.env_scope);
    const expiresAt = ctx.body.expires_at === null ? null : new Date(ctx.body.expires_at);
    // The environments of the company that are not archived (Q-65: an archived one grants nothing, so a token cannot name it; an id of
    // one is refused as unknown), locked: none of those named can be deleted before the token is stored (the trigger of the table
    // checks both as well). An archive or a restore waits for the row of the company, which is held above.
    const envs = await models.Environment.findAll({ attributes: ['id'], where: { archivedAt: null }, transaction, lock: transaction.LOCK.SHARE });
    const companyEnvIds = envs.map((env) => env.id);
    const refused = grantError(validateTokenGrant(creator, scopes, envScope, expiresAt?.getTime() ?? null, now, companyEnvIds));
    if (refused !== null) throw refused;

    const issued = issueToken(tokenKindFor(scopes));
    const row = await models.ApiToken.create(
      {
        orgId,
        name: ctx.body.name,
        tokenHash: issued.hash,
        mask: issued.mask,
        scopes,
        ...fromEnvScope(envScope),
        createdBy: creator.userId,
        expiresAt,
      },
      { transaction },
    );
    const token = stored({ ...row.get({ plain: true }), lastUsedAt: null, expiresAt });
    await ctx.audit.record({ objectType: 'api_token', objectId: token.id, after: tokenAudit(token) });
    // The only answer that carries the value; the contract says it is never stored for an Idempotency-Key.
    return { ...tokenView(token), token: issued.token.expose() };
  }

  @Route(orgsApiTokensRevoke)
  async revoke(@Ctx() ctx: RequestContext<typeof orgsApiTokensRevoke>): Promise<undefined> {
    const { models, transaction } = tenantOf(ctx);
    const row = await models.ApiToken.findOne({ where: { id: ctx.params.id }, attributes: [...LISTED], transaction, lock: transaction.LOCK.UPDATE });
    if (row === null) throw new ApiError('not_found', 'no such token');
    const token = stored(row);
    await models.ApiToken.destroy({ where: { id: token.id }, transaction });
    await ctx.audit.record({ objectType: 'api_token', objectId: token.id, before: tokenAudit(token) });
    return undefined;
  }
}
