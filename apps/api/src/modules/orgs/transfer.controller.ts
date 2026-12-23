// The owner hands the company to one of its admins (T-383, BUSINESS_LOGIC 1: "передать владение" is the owner's alone; core
// `org.transfer_ownership`, `validateOwnershipTransfer`). One transaction: the owner becomes an admin, the admin the owner.
//
// Exactly one owner (the invariant this route keeps): an owner is made only by POST /orgs and by this route, and this route makes one
// while it unmakes one in the same transaction, so the number of owners never moves. What could still break it is a concurrent change
// of either row; both rows are locked FOR NO KEY UPDATE in the order of their user ids before anything is read for the decision:
//   - two transfers of one owner (to B and to C): both hold the owner's row FOR SHARE from the request pipeline and both need it FOR NO
//     KEY UPDATE, so Postgres ends one of them with a deadlock (409 `conflict`, try again), or the later one waits, reads the owner as an
//     admin and is refused (403). Never two new owners.
//   - a change of the target's role (PATCH members) locks the same row: the transfer waits and reads the role that committed.
//   - a removal or a leaving of the target locks the row FOR UPDATE, which conflicts with this lock: the transfer waits and finds no
//     member (404), or the removal waits and then finds an owner, whom core lets no admin remove and who is the last one.
// No company row lock: the transfer touches no invites (the reason removal and leaving take it, see README.md).
import { Controller, Inject } from '@nestjs/common';
import { validateOwnershipTransfer, type MemberChangeError, type Subject } from '@dozor/core/config';
import { orgsTransferOwnership } from '@dozor/contracts/orgs';
import { toEnvScope } from '@dozor/database/models/core';
import { ApiError, Ctx, FoundationError, Route, type RequestContext } from '../../app/index.ts';
import { ACCESS_CHANGES, type AccessChanges, announceAccessChange } from './access-changes.ts';
import { findMembership, memberOf, memberResponses, memberSnapshot, tenantOf } from './data.ts';
import { memberError, refuse } from './errors.ts';

/**
 * Who may receive the ownership: the acceptance of T-383 says "to an admin member". Core alone would let any unlimited member through
 * (an engineer or a viewer would jump to the top); this route asks for an admin, so the new owner already manages the company.
 */
export const TRANSFER_TARGET_ROLE = 'admin';
/** The role the former owner keeps (BUSINESS_LOGIC 1 names none; an admin can still run the company, the new owner may change it). */
export const FORMER_OWNER_ROLE = 'admin';

export type TransferRefusal = MemberChangeError | 'transfer_target_not_admin';

/**
 * Every reason to refuse, core first. A stored role that is no role at all is a defect of the row (core calls it role_invalid, which
 * the API would answer as a bad `body.role` the client never sent), so it becomes target_role_invalid, a fault of the server.
 */
export function transferRefusals(actor: Subject, target: Subject, targetIsActor: boolean): readonly TransferRefusal[] {
  const errors: TransferRefusal[] = validateOwnershipTransfer(actor, target, targetIsActor).map((code) => (code === 'role_invalid' ? 'target_role_invalid' : code));
  if (errors.includes('not_allowed')) return errors;
  if (target.role !== TRANSFER_TARGET_ROLE && !errors.includes('target_role_invalid')) errors.push('transfer_target_not_admin');
  return errors;
}

/** Throws the first refusal: core's through `refuse` (the one table of the module), the admin rule here. */
function refuseTransfer(errors: readonly TransferRefusal[]): void {
  const core = errors.filter((code): code is MemberChangeError => code !== 'transfer_target_not_admin');
  refuse(core);
  if (errors.includes('transfer_target_not_admin')) {
    throw new ApiError('invalid_state', 'ownership is transferred to an admin of the company', { field: 'body.user_id' });
  }
}

const noSuchMember = (): ApiError => new ApiError('not_found', 'no such member', { field: 'body.user_id' });

@Controller()
export class TransferOwnershipController {
  constructor(@Inject(ACCESS_CHANGES) private readonly access: AccessChanges) {}

  @Route(orgsTransferOwnership)
  async transfer(@Ctx() ctx: RequestContext<typeof orgsTransferOwnership>): Promise<unknown> {
    const scope = tenantOf(ctx);
    const actor = memberOf(ctx);
    // Postgres orders uuids as their lowercase text: the same spelling for the comparison and the lock order below.
    const targetId = ctx.body.user_id.toLowerCase();
    if (targetId === actor.userId.toLowerCase()) {
      // To oneself: refused before any lock (core says why; never let through even if core said nothing).
      refuse(validateOwnershipTransfer(actor, { role: actor.role, envScope: actor.envScope }, true));
      throw memberError('transfer_to_self');
    }

    // Both rows, in the order of their ids (the fixed order every writer of two memberships keeps).
    const locked = new Map<string, Awaited<ReturnType<typeof findMembership>>>();
    const actorId = actor.userId.toLowerCase();
    for (const userId of [actorId, targetId].sort()) locked.set(userId, await findMembership(scope, userId, 'change'));
    const owner = locked.get(actorId) ?? null;
    const target = locked.get(targetId) ?? null;
    // The pipeline read the actor in this transaction FOR SHARE: the row cannot be gone.
    if (owner === null) throw new FoundationError('the acting member has no row');
    if (target === null) throw noSuchMember();
    refuseTransfer(transferRefusals({ role: owner.role, envScope: toEnvScope(owner) }, { role: target.role, envScope: toEnvScope(target) }, false));

    const before = { owner: memberSnapshot(owner), target: memberSnapshot(target) };
    const { models, transaction } = scope;
    await models.Membership.update({ role: FORMER_OWNER_ROLE }, { where: { userId: owner.userId }, transaction });
    await models.Membership.update({ role: 'owner' }, { where: { userId: target.userId }, transaction });
    const previous = await findMembership(scope, owner.userId, 'none');
    const next = await findMembership(scope, target.userId, 'none');
    if (previous === null || next === null) throw new FoundationError('a member of the transfer has no row after it');
    await ctx.audit.record({ objectType: 'member', objectId: owner.userId, before: before.owner, after: memberSnapshot(previous) });
    await ctx.audit.record({ objectType: 'member', objectId: target.userId, before: before.target, after: memberSnapshot(next) });
    // Both roles changed: their live connections recheck after the COMMIT.
    announceAccessChange(this.access, ctx, scope.orgId, owner.userId);
    announceAccessChange(this.access, ctx, scope.orgId, target.userId);
    const [previousOwner, newOwner] = await memberResponses(scope, [previous, next]);
    if (previousOwner === undefined || newOwner === undefined) throw new FoundationError('a member of the transfer has no answer');
    return { previous_owner: previousOwner, owner: newOwner };
  }
}
