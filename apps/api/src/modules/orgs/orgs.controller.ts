// The company itself: create (the creator becomes its owner), read, change the settings, leave it.
import type { IncomingMessage } from 'node:http';
import { Controller, Inject, Req } from '@nestjs/common';
import { can, isProductionEnvironment, validateEnvironmentSet, validateMemberLeave } from '@dozor/core/config';
import type { Region } from '@dozor/contracts/common';
import { COMPANY_REGIONS, newCompanyRegion } from './regions.ts';
import { orgsCreate, orgsGet, orgsLeave, orgsUpdate } from '@dozor/contracts/orgs';
import { fromEnvScope, toEnvScope } from '@dozor/database/models/core';
import { ApiError, auditSnapshot, Ctx, FoundationError, LOGGER, type Logger, Route, type RequestContext } from '../../app/index.ts';
import { ACCESS_CHANGES, type AccessChanges, announceAccessChange } from './access-changes.ts';
import { loadMfaRequired, secondFactorOf } from '../auth/company-mfa.ts';
import { findMembership, loadOrg, memberOf, memberSnapshot, orgResponse, ownerCount, storeMfaRequired, tenantOf } from './data.ts';
import { environmentSetError, refuse } from './errors.ts';
import { MFA_SWITCH, type MfaSwitchRule, mfaSwitchRefusal } from './mfa-policy.ts';
import { recordCreationAddress } from './signup-address.ts';
import { withFreeSlug } from './slug.ts';

const ORG_AUDIT = ['id', 'name', 'slug', 'region', 'timezone', 'aiEnabled'] as const;

/** The audit snapshot of the company: its row and the company-required second factor of org_settings (T-382). */
function orgSnapshot(row: Parameters<typeof auditSnapshot>[0], mfaRequired: boolean): Record<string, unknown> {
  return { ...auditSnapshot(row, ORG_AUDIT), mfaRequired };
}

@Controller()
export class OrgsController {
  constructor(
    @Inject(ACCESS_CHANGES) private readonly access: AccessChanges,
    @Inject(MFA_SWITCH) private readonly mfaSwitch: MfaSwitchRule,
    @Inject(COMPANY_REGIONS) private readonly regions: readonly [Region, ...Region[]],
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  /**
   * A new company in ONE transaction: the company with a free slug, the address it was created from (org_signups, T-461; skipped and
   * logged without the address when the request names none), its settings, the environments (production mandatory), the creator as its
   * unlimited owner, and the audit entries. The pipeline opened the tenant scope of the fresh id with app.user_id.
   */
  @Route(orgsCreate, { newOrg: true })
  async create(@Ctx() ctx: RequestContext<typeof orgsCreate>, @Req() request: IncomingMessage): Promise<unknown> {
    const scope = tenantOf(ctx);
    if (ctx.principal.kind !== 'user') throw new FoundationError('a company is created by a person');
    const userId = ctx.principal.userId;
    const { name, timezone, environments } = ctx.body;
    const region = newCompanyRegion(this.regions, ctx.body.region);
    const invalid = environmentSetError(validateEnvironmentSet(environments));
    if (invalid !== null) throw invalid;

    const { models, transaction, orgId } = scope;
    await withFreeSlug(scope, name, (slug) => models.Org.create({ id: orgId, name, slug, region, timezone }, { transaction }));
    // Right after the row it refers to; never read back by the app (Q-98: dozor_app may only insert it).
    await recordCreationAddress(scope, request, this.logger);
    await models.OrgSettings.create({ orgId }, { transaction });
    const owner = await models.Membership.create({ orgId, userId, role: 'owner', ...fromEnvScope(null) }, { transaction });
    const org = await loadOrg(scope, 'none');
    const mfaRequired = await loadMfaRequired(scope);
    await ctx.audit.record({ objectType: 'org', objectId: orgId, after: orgSnapshot(org, mfaRequired) });
    for (const env of environments) {
      // On-call is on for production only; the others are switched on in the environment settings (T-032).
      const row = await models.Environment.create({ orgId, name: env.name, key: env.key, oncallEnabled: isProductionEnvironment(env) }, { transaction });
      await ctx.audit.record({ objectType: 'environment', objectId: row.id, envId: row.id, after: auditSnapshot(row, ['id', 'name', 'key', 'oncallEnabled']) });
    }
    await ctx.audit.record({ objectType: 'member', objectId: userId, after: memberSnapshot(owner) });
    return orgResponse(org, mfaRequired);
  }

  @Route(orgsGet)
  async get(@Ctx() ctx: RequestContext<typeof orgsGet>): Promise<unknown> {
    const scope = tenantOf(ctx);
    return orgResponse(await loadOrg(scope, 'none'), await loadMfaRequired(scope));
  }

  /**
   * Name and time zone: org.settings; the AI switch also needs org.ai (both owner and admin today, checked apart all the same); the
   * company-required second factor needs org.mfa_policy (owner only, T-382), whatever value is sent. Every check of a field comes
   * before any write. The company row is locked first (NO KEY UPDATE), which also serialises the changes of org_settings. The owner's
   * own second factor for the switch-on rule (mfa-policy.ts) is the one their session was authenticated with (no second connection).
   */
  @Route(orgsUpdate)
  async update(@Ctx() ctx: RequestContext<typeof orgsUpdate>): Promise<unknown> {
    const scope = tenantOf(ctx);
    const member = memberOf(ctx);
    const { name, timezone, ai_enabled: aiEnabled, mfa_required: mfaRequired } = ctx.body;
    if (aiEnabled !== undefined && !can(member, 'org.ai')) {
      throw new ApiError('forbidden', 'your role does not allow changing this field', { field: 'body.ai_enabled' });
    }
    if (mfaRequired !== undefined && !can(member, 'org.mfa_policy')) {
      throw new ApiError('forbidden', 'only the owner changes the second-factor requirement', { field: 'body.mfa_required' });
    }
    const { models, transaction, orgId } = scope;
    const stored = await loadOrg(scope, 'change');
    const storedMfa = await loadMfaRequired(scope);
    const before = orgSnapshot(stored, storedMfa);
    if (mfaRequired !== undefined) {
      const turningOn = mfaRequired && !storedMfa;
      const refusal = mfaSwitchRefusal(this.mfaSwitch, turningOn, turningOn && secondFactorOf(ctx.principal));
      if (refusal !== null) {
        throw new ApiError('invalid_state', 'switch on your own second factor before requiring it from the company', { field: 'body.mfa_required' });
      }
    }
    const changes = {
      ...(name === undefined ? {} : { name }),
      ...(timezone === undefined ? {} : { timezone }),
      ...(aiEnabled === undefined ? {} : { aiEnabled }),
    };
    if (Object.keys(changes).length > 0) await models.Org.update(changes, { where: { id: orgId }, transaction });
    if (mfaRequired !== undefined && mfaRequired !== storedMfa) {
      await storeMfaRequired(scope, mfaRequired);
      // Switched on: open sockets of members without a second factor lose the company at once (company-wide recheck after the
      // COMMIT, ws/access.ts), not at their next periodic recheck. Switched off only widens access: nothing to close.
      if (mfaRequired) this.access.accessChanged(ctx, orgId, null);
    }
    const org = await loadOrg(scope, 'none');
    const nowMfa = await loadMfaRequired(scope);
    await ctx.audit.record({ objectType: 'org', objectId: orgId, before, after: orgSnapshot(org, nowMfa) });
    return orgResponse(org, nowMfa);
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
