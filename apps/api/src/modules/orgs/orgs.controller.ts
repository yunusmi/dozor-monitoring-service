// The company itself: create (the creator becomes its owner), read, change the settings, leave it.
import { Controller, Inject } from '@nestjs/common';
import { can, isProductionEnvironment, validateEnvironmentSet, validateMemberLeave } from '@dozor/core/config';
import { orgsCreate, orgsGet, orgsLeave, orgsUpdate } from '@dozor/contracts/orgs';
import { fromEnvScope, toEnvScope } from '@dozor/database/models/core';
import { ApiError, auditSnapshot, Ctx, FoundationError, Route, type RequestContext } from '../../app/index.ts';
import { ACCESS_CHANGES, type AccessChanges, announceAccessChange } from './access-changes.ts';
import { findMembership, loadOrg, memberOf, memberSnapshot, orgResponse, ownerCount, tenantOf } from './data.ts';
import { environmentSetError, refuse } from './errors.ts';
import { withFreeSlug } from './slug.ts';

const ORG_AUDIT = ['id', 'name', 'slug', 'region', 'timezone', 'aiEnabled'] as const;

@Controller()
export class OrgsController {
  constructor(@Inject(ACCESS_CHANGES) private readonly access: AccessChanges) {}

  /**
   * A new company in ONE transaction: the company with a free slug, its settings, the environments (production mandatory), the creator
   * as its unlimited owner, and the audit entries. The pipeline opened the tenant scope of the fresh id with app.user_id.
   */
  @Route(orgsCreate, { newOrg: true })
  async create(@Ctx() ctx: RequestContext<typeof orgsCreate>): Promise<unknown> {
    const scope = tenantOf(ctx);
    if (ctx.principal.kind !== 'user') throw new FoundationError('a company is created by a person');
    const userId = ctx.principal.userId;
    const { name, region, timezone, environments } = ctx.body;
    const invalid = environmentSetError(validateEnvironmentSet(environments));
    if (invalid !== null) throw invalid;

    const { models, transaction, orgId } = scope;
    await withFreeSlug(scope, name, (slug) => models.Org.create({ id: orgId, name, slug, region, timezone }, { transaction }));
    await models.OrgSettings.create({ orgId }, { transaction });
    const owner = await models.Membership.create({ orgId, userId, role: 'owner', ...fromEnvScope(null) }, { transaction });
    const org = await loadOrg(scope, 'none');
    await ctx.audit.record({ objectType: 'org', objectId: orgId, after: auditSnapshot(org, ORG_AUDIT) });
    for (const env of environments) {
      // On-call is on for production only; the others are switched on in the environment settings (T-032).
      const row = await models.Environment.create({ orgId, name: env.name, key: env.key, oncallEnabled: isProductionEnvironment(env) }, { transaction });
      await ctx.audit.record({ objectType: 'environment', objectId: row.id, envId: row.id, after: auditSnapshot(row, ['id', 'name', 'key', 'oncallEnabled']) });
    }
    await ctx.audit.record({ objectType: 'member', objectId: userId, after: memberSnapshot(owner) });
    return orgResponse(org);
  }

  @Route(orgsGet)
  async get(@Ctx() ctx: RequestContext<typeof orgsGet>): Promise<unknown> {
    return orgResponse(await loadOrg(tenantOf(ctx), 'none'));
  }

  /** Name and time zone: org.settings; the AI switch also needs org.ai (both owner and admin today, checked apart all the same). */
  @Route(orgsUpdate)
  async update(@Ctx() ctx: RequestContext<typeof orgsUpdate>): Promise<unknown> {
    const scope = tenantOf(ctx);
    const member = memberOf(ctx);
    const { name, timezone, ai_enabled: aiEnabled } = ctx.body;
    if (aiEnabled !== undefined && !can(member, 'org.ai')) {
      throw new ApiError('forbidden', 'your role does not allow changing this field', { field: 'body.ai_enabled' });
    }
    const { models, transaction, orgId } = scope;
    const before = auditSnapshot(await loadOrg(scope, 'change'), ORG_AUDIT);
    const changes = {
      ...(name === undefined ? {} : { name }),
      ...(timezone === undefined ? {} : { timezone }),
      ...(aiEnabled === undefined ? {} : { aiEnabled }),
    };
    if (Object.keys(changes).length > 0) await models.Org.update(changes, { where: { id: orgId }, transaction });
    const org = await loadOrg(scope, 'none');
    await ctx.audit.record({ objectType: 'org', objectId: orgId, before, after: auditSnapshot(org, ORG_AUDIT) });
    return orgResponse(org);
  }

  /**
   * Leaving on one's own (Q-39 16): any member (core `org.leave`, also one limited to some environments), without the right to manage
   * members; the last owner may not. The company row first (NO KEY UPDATE), as every change of invites takes it: the deletion sets
   * invites.invited_by to NULL, and an acceptance holding its invite while it waits for this membership would deadlock (accept.ts).
   * Then the own row and, for an owner, every owner row are locked before the owners are counted, so two owners cannot both leave.
   */
  @Route(orgsLeave)
  async leave(@Ctx() ctx: RequestContext<typeof orgsLeave>): Promise<undefined> {
    const scope = tenantOf(ctx);
    const { userId } = memberOf(ctx);
    await loadOrg(scope, 'change');
    const row = await findMembership(scope, userId, 'delete');
    if (row === null) throw new ApiError('not_found', 'no such company');
    const owners = await ownerCount(scope, row.role === 'owner');
    refuse(validateMemberLeave({ role: row.role, envScope: toEnvScope(row) }, owners));
    await scope.models.Membership.destroy({ where: { userId }, transaction: scope.transaction });
    await ctx.audit.record({ objectType: 'member', objectId: userId, before: memberSnapshot(row) });
    announceAccessChange(this.access, ctx, scope.orgId, userId);
    return undefined;
  }
}
