// Members of a company: the list, a change of role, environments and teams, the removal of another member. Every rule about who may
// change whom is core's (validateMemberUpdate, validateMemberRemoval); the number of owners is read in the transaction that writes.
import { Controller, Inject } from '@nestjs/common';
import { validateMemberRemoval, validateMemberUpdate } from '@dozor/core/config';
import { orgsMembersList, orgsMembersRemove, orgsMembersUpdate } from '@dozor/contracts/orgs';
import { fromEnvScope, toEnvScope } from '@dozor/database/models/core';
import { ApiError, Ctx, Route, type RequestContext } from '../../app/index.ts';
import { ACCESS_CHANGES, type AccessChanges, announceAccessChange } from './access-changes.ts';
import { companyEnvIds, findMembership, loadOrg, memberOf, memberResponses, memberSnapshot, ownerCount, tenantOf } from './data.ts';
import { refuse } from './errors.ts';

/** The contract answers at most this many members. */
export const MAX_MEMBERS = 1000;

const noSuchMember = (): ApiError => new ApiError('not_found', 'no such member');

/** Teams as sent, without repeats (the order of the first occurrence is kept). */
export function uniqueTeams(teams: readonly string[]): string[] {
  return [...new Set(teams)];
}

@Controller()
export class MembersController {
  constructor(@Inject(ACCESS_CHANGES) private readonly access: AccessChanges) {}

  /** Q-57 is open: who may see the members. Until then it is the company-level `view` of the descriptor, so a limited member is refused. */
  @Route(orgsMembersList)
  async list(@Ctx() ctx: RequestContext<typeof orgsMembersList>): Promise<unknown> {
    const scope = tenantOf(ctx);
    const rows = await scope.models.Membership.findAll({
      order: [
        ['createdAt', 'ASC'],
        ['userId', 'ASC'],
      ],
      limit: MAX_MEMBERS,
      transaction: scope.transaction,
    });
    return memberResponses(scope, rows);
  }

  @Route(orgsMembersUpdate)
  async update(@Ctx() ctx: RequestContext<typeof orgsMembersUpdate>): Promise<unknown> {
    const scope = tenantOf(ctx);
    const actor = memberOf(ctx);
    const target = await findMembership(scope, ctx.params.user, 'change');
    if (target === null) throw noSuchMember();
    const stored = { role: target.role, envScope: toEnvScope(target) };
    const { role, env_scope: envScope, teams } = ctx.body;
    const newRole = role ?? stored.role;
    const newScope = envScope === undefined ? stored.envScope : envScope;
    // The owners are locked whenever the change may take an owner away; otherwise a plain count in this transaction.
    const owners = await ownerCount(scope, stored.role === 'owner');
    refuse(validateMemberUpdate(actor, stored, newRole, newScope, owners, await companyEnvIds(scope)));

    const before = memberSnapshot(target);
    await scope.models.Membership.update(
      { role: newRole, ...fromEnvScope(newScope), ...(teams === undefined ? {} : { teams: uniqueTeams(teams) }) },
      { where: { userId: target.userId }, transaction: scope.transaction },
    );
    const after = await findMembership(scope, target.userId, 'none');
    if (after === null) throw noSuchMember();
    await ctx.audit.record({ objectType: 'member', objectId: target.userId, before, after: memberSnapshot(after) });
    // Teams alone give no access; a role or a scope does.
    if (after.role !== stored.role || JSON.stringify(toEnvScope(after)) !== JSON.stringify(stored.envScope)) {
      announceAccessChange(this.access, ctx, scope.orgId, target.userId);
    }
    const [answer] = await memberResponses(scope, [after]);
    return answer;
  }

  @Route(orgsMembersRemove)
  async remove(@Ctx() ctx: RequestContext<typeof orgsMembersRemove>): Promise<undefined> {
    const scope = tenantOf(ctx);
    const actor = memberOf(ctx);
    // The company row first, like leaving (see orgs.controller.ts): the deletion touches the invites the member sent (SET NULL).
    await loadOrg(scope, 'change');
    const target = await findMembership(scope, ctx.params.user, 'delete');
    if (target === null) throw noSuchMember();
    const stored = { role: target.role, envScope: toEnvScope(target) };
    const owners = await ownerCount(scope, stored.role === 'owner');
    refuse(validateMemberRemoval(actor, stored, target.userId === actor.userId, owners));
    // Invites the member sent and API tokens they created lose their sender or creator (ON DELETE SET NULL): both stop working (Q-39, Q-51).
    await scope.models.Membership.destroy({ where: { userId: target.userId }, transaction: scope.transaction });
    await ctx.audit.record({ objectType: 'member', objectId: target.userId, before: memberSnapshot(target) });
    announceAccessChange(this.access, ctx, scope.orgId, target.userId);
    return undefined;
  }
}
