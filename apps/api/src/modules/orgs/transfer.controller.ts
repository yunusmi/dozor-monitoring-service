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
//
// T-420 (owner answer Q-135), after the decision and before any write:
//   - in a company that requires a second factor, the target must have one (409 mfa_required on body.user_id);
//   - the owner confirms with the strongest factor they have (step-up.ts), checked and used in this transaction;
//   - both owners get a letter through the outbox in this transaction (ownership-mail.ts).
// Refusals about the target come first, so they cost the owner no try of a factor.
import { Controller, Inject } from '@nestjs/common';
import { validateOwnershipTransfer, type MemberChangeError, type Subject } from '@dozor/core/config';
import { orgsTransferOwnership } from '@dozor/contracts/orgs';
import type { Keyring } from '@dozor/crypto/keyring';
import type { PasswordHasher } from '@dozor/crypto/password';
import type { TenantScope } from '@dozor/database/client';
import { toEnvScope } from '@dozor/database/models/core';
import { type ApiDatabase, type ApiModels, ApiError, Ctx, DATABASE, FoundationError, KEYRING, Route, type RequestContext } from '../../app/index.ts';
import { AttemptStore } from '../auth/attempts.ts';
import { hasSecondFactor, loadMfaRequired } from '../auth/company-mfa.ts';
import { PASSWORD_HASHER } from '../auth/tokens.ts';
import { ACCESS_CHANGES, type AccessChanges, announceAccessChange } from './access-changes.ts';
import { findMembership, memberOf, memberResponses, memberSnapshot, tenantOf } from './data.ts';
import { memberError, refuse } from './errors.ts';
import { OWNERSHIP_MAIL, ownershipLetters, type OwnershipMail } from './ownership-mail.ts';
import { proofOf, proveOwner } from './step-up.ts';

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

/** The language of a member's account for their letter (the policy of `users` shows the members of this company). */
async function accountOf(scope: TenantScope<ApiModels>, userId: string): Promise<{ userId: string; locale: unknown }> {
  const user = await scope.models.User.findOne({ where: { id: userId }, attributes: ['id', 'locale'], transaction: scope.transaction });
  if (user === null) throw new FoundationError('a member of the transfer has no visible account');
  return { userId, locale: user.locale };
}

const noSuchMember = (): ApiError => new ApiError('not_found', 'no such member', { field: 'body.user_id' });

/**
 * T-420: in a company that requires a second factor the new owner must have it on, or the company would get an owner it refuses
 * (403 mfa_required on every request). 409, not the 403 of the pipeline: that one tells the CALLER to set up their own factor.
 */
export const targetWithoutSecondFactor = (): ApiError =>
  new ApiError('mfa_required', 'this company requires a second factor: the new owner must switch it on first', { field: 'body.user_id', status: 409 });

/**
 * Whether the target has a second factor. Their user_credentials row is visible only in a scope of their own account (RLS `self`), so it
 * is read in a short transaction of that account, the way the session authenticator reads it (hasSecondFactor). Not locked: switching
 * it off right after this read gives a company whose owner it refuses until they switch it on again (the enforcement of T-382).
 */
export type TargetSecondFactor = (userId: string) => Promise<boolean>;

@Controller()
export class TransferOwnershipController {
  readonly #targetSecondFactor: TargetSecondFactor;

  constructor(
    @Inject(ACCESS_CHANGES) private readonly access: AccessChanges,
    @Inject(OWNERSHIP_MAIL) private readonly mail: OwnershipMail,
    @Inject(AttemptStore) private readonly attempts: AttemptStore,
    @Inject(PASSWORD_HASHER) private readonly hasher: PasswordHasher,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(DATABASE) database: ApiDatabase,
  ) {
    this.#targetSecondFactor = (userId) => database.user(userId, (scope) => hasSecondFactor(scope, userId));
  }

  /** `accountRows`: app.user_id of the owner beside app.org_id, so the step-up reads and uses the owner's own credentials here. */
  @Route(orgsTransferOwnership, { accountRows: true })
  async transfer(@Ctx() ctx: RequestContext<typeof orgsTransferOwnership>): Promise<unknown> {
    const scope = tenantOf(ctx);
    const actor = memberOf(ctx);
    // The contract lets exactly one factor through; anything else here is refused, never let through.
    const proof = proofOf(ctx.body);
    if (proof === null) throw new ApiError('validation_failed', 'confirm with exactly one of current_password, code, backup_code', { field: 'body.current_password' });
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
    if ((await loadMfaRequired(scope)) && !(await this.#targetSecondFactor(target.userId))) throw targetWithoutSecondFactor();
    // The owner's own account in this transaction (accountRows set app.user_id to the person of the session; never anybody else's).
    if (ctx.principal.kind !== 'user' || ctx.principal.userId.toLowerCase() !== owner.userId.toLowerCase()) throw new FoundationError('the step-up runs for the signed-in person only');
    await proveOwner({ attempts: this.attempts, hasher: this.hasher, keyring: this.keyring }, { ...scope, userId: owner.userId }, proof, ctx.now);

    const before = { owner: memberSnapshot(owner), target: memberSnapshot(target) };
    const { models, transaction } = scope;
    await models.Membership.update({ role: FORMER_OWNER_ROLE }, { where: { userId: owner.userId }, transaction });
    await models.Membership.update({ role: 'owner' }, { where: { userId: target.userId }, transaction });
    const previous = await findMembership(scope, owner.userId, 'none');
    const next = await findMembership(scope, target.userId, 'none');
    if (previous === null || next === null) throw new FoundationError('a member of the transfer has no row after it');
    await ctx.audit.record({ objectType: 'member', objectId: owner.userId, before: before.owner, after: memberSnapshot(previous) });
    await ctx.audit.record({ objectType: 'member', objectId: target.userId, before: before.target, after: memberSnapshot(next) });
    await this.mail.deliver(scope, ownershipLetters(await accountOf(scope, owner.userId), await accountOf(scope, target.userId)));
    // Both roles changed: their live connections recheck after the COMMIT.
    announceAccessChange(this.access, ctx, scope.orgId, owner.userId);
    announceAccessChange(this.access, ctx, scope.orgId, target.userId);
    const [previousOwner, newOwner] = await memberResponses(scope, [previous, next]);
    if (previousOwner === undefined || newOwner === undefined) throw new FoundationError('a member of the transfer has no answer');
    return { previous_owner: previousOwner, owner: newOwner };
  }
}
