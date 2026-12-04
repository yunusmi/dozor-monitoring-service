// Accepting an invite: the part that belongs to the company. It runs in the tenant scope of the invite's company with app.user_id of the
// account that accepts (the policy of `memberships` lets only the person themselves become a member). The account itself, its password
// and the session are the sign-up's (T-030): `POST /invites/{token}/accept` is bound once those exist (see README.md of this module).
//
// In ONE transaction:
//   0. the company row is locked NO KEY UPDATE (the order of invite creation and of an environment archive);
//   1. the invite row is locked; the account must have exactly the invited address (the address is not editable, BUSINESS_LOGIC 1);
//   2. the sender's membership of NOW is read with a share lock (Q-51): an invite is not usable after its sender lost the right to
//      invite, and the sender cannot lose it between this check and the write;
//   3. core decides (validateInviteAcceptance): expired, used, already a member, a stored role or scope that is no longer valid;
//   4. environments deleted since are dropped from the scope; a limited invite with none left is invalid (Q-62 2);
//   5. accepted_at is set by a conditional update (accepted_at IS NULL and not expired): of two acceptances at once exactly one wins;
//   6. the membership is inserted and audited.
import { validateInviteAcceptance } from '@dozor/core/config';
import type { TenantScope } from '@dozor/database/client';
import { fromEnvScope, intersectEnvScope, loadMember, toEnvScope } from '@dozor/database/models/core';
import { ApiError, type ApiModels, type AuditEntry } from '../../app/index.ts';
import { memberSnapshot } from './data.ts';
import { refuse } from './errors.ts';

// Sequelize 6 operators are registered symbols (lib/operators.js); the API has no dependency on sequelize (see app/pagination.ts).
const GT = Symbol.for('gt');

export interface AcceptedInvite {
  readonly orgId: string;
  readonly userId: string;
  readonly role: string;
  readonly envScope: readonly string[] | null;
}

/** Where the audit entry goes: `ctx.audit.recordIn` on a public route. */
export type RecordAudit = (scope: TenantScope<ApiModels>, entry: AuditEntry) => Promise<void>;

const noInvite = (): ApiError => new ApiError('token_invalid', 'the invite is not valid');

/**
 * `scope`: db.tenant(invite.orgId, { userId }) of the accepting account `userId` (the same id). `inviteId` comes from the hash lookup of the token
 * (findInviteByHash). The account must exist in this transaction already (created by the sign-up, or the signed-in person).
 */
export async function acceptInvite(
  scope: TenantScope<ApiModels>,
  userId: string,
  inviteId: string,
  now: Date,
  record: RecordAudit,
): Promise<AcceptedInvite> {
  const { models, transaction, orgId } = scope;
  // The company row first, NO KEY UPDATE, as the creation of invites and the archive of an environment take it (T-032 review I5): an
  // archive reads the invites FOR SHARE after it locked an environment, and an acceptance locks the environments of its scope FOR SHARE
  // after its invite; without one row both take first they could wait for each other.
  await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
  const invite = await models.Invite.findOne({ where: { id: inviteId }, lock: transaction.LOCK.UPDATE, transaction });
  if (invite === null) throw noInvite();
  const account = await models.User.findOne({ where: { id: userId }, attributes: ['id', 'email'], transaction });
  // citext in the database; the comparison here is the same: case-insensitive.
  if (account === null || account.email.toLowerCase() !== invite.email.toLowerCase()) throw noInvite();

  const existing = await loadMember(scope, userId, 'none');
  const inviter = invite.invitedBy === null ? null : await loadMember(scope, invite.invitedBy, 'share');
  const stored = { role: invite.role, envScope: toEnvScope(invite), expiresAt: invite.expiresAt.getTime(), acceptedAt: invite.acceptedAt?.getTime() ?? null };
  refuse(validateInviteAcceptance(stored, existing?.role ?? null, now.getTime(), inviter));

  const envScope = await intersectEnvScope(scope, stored.envScope, 'share');
  if (envScope !== null && envScope.length === 0) throw new ApiError('invalid_state', 'the environments of the invite no longer exist, ask for a new one');

  const [updated] = await models.Invite.update(
    { acceptedAt: now },
    { where: { id: invite.id, acceptedAt: null, expiresAt: { [GT]: now } } as never, transaction },
  );
  if (updated !== 1) throw new ApiError('token_invalid', 'the invite has been used');

  const member = await models.Membership.create({ orgId, userId, role: invite.role, ...fromEnvScope(envScope) }, { transaction });
  await record(scope, { action: 'invites.accept', objectType: 'member', objectId: userId, after: { ...memberSnapshot(member), invite_id: invite.id } });
  return { orgId, userId, role: member.role, envScope };
}
