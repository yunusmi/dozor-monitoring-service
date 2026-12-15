// Accepting an invite: the part that belongs to the company. It runs in the tenant scope of the invite's company with app.user_id of the
// account that accepts (the policy of `memberships` lets only the person themselves become a member). The route `POST /invites/{token}/accept`
// (accept.controller.ts) makes the account and the session (T-030), or takes the signed-in one, in that same transaction.
//
// In ONE transaction:
//   0. the company row is locked NO KEY UPDATE (the order of invite creation and of an environment archive);
//   1. the invite row is locked FOR UPDATE and its token hash compared again (constant time): a resend keeps the id but changes the
//      hash, so a request that matched the old link before the resend must not accept the new row; the account must have exactly
//      the invited address (not editable, BUSINESS_LOGIC 1);
//   2. the sender's membership of NOW is read with a share lock (Q-51): an invite is not usable after its sender lost the right to
//      invite, and the sender cannot lose it between this check and the write;
//   3. core decides (validateInviteAcceptance): expired, used, already a member, a stored role or scope that is no longer valid;
//   4. environments deleted since are dropped from the scope; a limited invite with none left is invalid (Q-62 2);
//   5. accepted_at is set by a conditional update (accepted_at IS NULL and not expired): of two acceptances at once exactly one wins;
//   6. the membership is inserted with the role, the scope and the teams of the invite (T-249), and audited.
// An invite that is expired, used or gone answers exactly like an unknown token (token_invalid): the link says nothing about its state.
//
// Locks and the sender leaving (T-031 review): the order here is company row, invite FOR UPDATE, sender's membership FOR SHARE. Deleting
// that membership (leave, removal) sets invites.invited_by to NULL (ON DELETE SET NULL), which locks the invite rows the sender sent.
// Leave and removal therefore take the company row NO KEY UPDATE first as well (orgs.controller.ts, members.controller.ts): the two
// are serialised there and never hold one lock each. Should another path delete a membership without the company row, Postgres
// ends one of the two with a deadlock: 409 conflict, nothing half done, try again. orgs.integration.ts checks both orders.
//
// Steps 1 to 4 are `inviteOfToken` and `usableScope`; the preview (preview.ts) runs the same two without locks, so a link it shows is
// one acceptance would take at that moment, and one it refuses is refused with the same answer.
import { timingSafeEqual } from 'node:crypto';
import { validateInviteAcceptance } from '@dozor/core/config';
import type { TenantScope } from '@dozor/database/client';
import { type EnvScope, fromEnvScope, intersectEnvScope, loadMember, toEnvScope } from '@dozor/database/models/core';
import { ApiError, type ApiModels, type AuditEntry } from '../../app/index.ts';
import { memberSnapshot } from './data.ts';
import { refuse } from './errors.ts';

// Sequelize 6 operators are registered symbols (lib/operators.js); the API has no dependency on sequelize (see app/pagination.ts).
const GT = Symbol.for('gt');

/** Constant-time comparison of two token hashes; different lengths are different. */
export function sameHash(stored: Uint8Array, given: Uint8Array): boolean {
  return stored.length === given.length && timingSafeEqual(stored, given);
}

export interface AcceptedInvite {
  readonly orgId: string;
  readonly userId: string;
  readonly role: string;
  readonly envScope: readonly string[] | null;
}

/** Where the audit entry goes: `ctx.audit.recordIn` on a public route. */
export type RecordAudit = (scope: TenantScope<ApiModels>, entry: AuditEntry) => Promise<void>;

export const noInvite = (): ApiError => new ApiError('token_invalid', 'the invite is not valid');

/** A signed-in account of another address: the invite exists, but not for this account (the address is not named). */
export const otherAddress = (): ApiError => new ApiError('forbidden', 'this invite is for another address, sign in with that one');

type InviteRow = InstanceType<ApiModels['Invite']>;

/**
 * The invite row `inviteId` of the hash lookup, read again in the tenant scope; it must still carry the hash of the presented token (a
 * resend keeps the id and changes the hash). `lock`: FOR UPDATE (acceptance), `read`: no lock (preview). Anything else: token_invalid.
 */
export async function inviteOfToken(scope: TenantScope<ApiModels>, inviteId: string, tokenHash: Uint8Array, mode: 'lock' | 'read'): Promise<InviteRow> {
  const { models, transaction } = scope;
  const invite = await models.Invite.findOne({ where: { id: inviteId }, transaction, ...(mode === 'lock' ? { lock: transaction.LOCK.UPDATE } : {}) });
  if (invite === null || !sameHash(invite.tokenHash, tokenHash)) throw noInvite();
  return invite;
}

/**
 * The rules of core for using an invite now (validateInviteAcceptance), and the environments of its scope that still exist. Expired
 * or used answers exactly like an unknown token; the sender without the right to invite (Q-51) and a limited scope with no environment
 * left (Q-62 2) are invalid_state. `existingRole`: the role the accepting account has in the company already (null: none, or unknown
 * as in the preview). `lock`: the sender's membership and the environments FOR SHARE (acceptance), `read`: no lock (preview).
 */
export async function usableScope(scope: TenantScope<ApiModels>, invite: InviteRow, existingRole: string | null, now: Date, mode: 'lock' | 'read'): Promise<EnvScope> {
  const lock = mode === 'lock' ? 'share' : 'none';
  const inviter = invite.invitedBy === null ? null : await loadMember(scope, invite.invitedBy, lock);
  const stored = { role: invite.role, envScope: toEnvScope(invite), expiresAt: invite.expiresAt.getTime(), acceptedAt: invite.acceptedAt?.getTime() ?? null };
  const errors = validateInviteAcceptance(stored, existingRole, now.getTime(), inviter);
  // Expired or used: the same answer as an unknown token.
  if (errors.includes('invite_expired') || errors.includes('invite_accepted')) throw noInvite();
  refuse(errors);

  const envScope = await intersectEnvScope(scope, stored.envScope, lock);
  if (envScope !== null && envScope.length === 0) throw new ApiError('invalid_state', 'the environments of the invite no longer exist, ask for a new one');
  return envScope;
}

/**
 * `scope`: db.tenant(invite.orgId, { userId }) of the accepting account `userId` (the same id). `inviteId` comes from the hash lookup of the token
 * (findInviteByHash) and `tokenHash` is that hash: the locked row must still carry it. The account must exist in this transaction
 * already (created by the sign-up, or the signed-in person).
 */
export async function acceptInvite(
  scope: TenantScope<ApiModels>,
  userId: string,
  inviteId: string,
  tokenHash: Uint8Array,
  now: Date,
  record: RecordAudit,
): Promise<AcceptedInvite> {
  const { models, transaction, orgId } = scope;
  // The company row first, NO KEY UPDATE, as the creation of invites and the archive of an environment take it (T-032 review I5): an
  // archive reads the invites FOR SHARE after it locked an environment, and an acceptance locks the environments of its scope FOR SHARE
  // after its invite; without one row both take first they could wait for each other.
  await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
  const invite = await inviteOfToken(scope, inviteId, tokenHash, 'lock');
  const account = await models.User.findOne({ where: { id: userId }, attributes: ['id', 'email'], transaction });
  // citext in the database; the comparison here is the same: case-insensitive.
  if (account === null) throw noInvite();
  if (account.email.toLowerCase() !== invite.email.toLowerCase()) throw otherAddress();

  const existing = await loadMember(scope, userId, 'none');
  const envScope = await usableScope(scope, invite, existing?.role ?? null, now, 'lock');

  const [updated] = await models.Invite.update(
    { acceptedAt: now },
    { where: { id: invite.id, acceptedAt: null, expiresAt: { [GT]: now } } as never, transaction },
  );
  if (updated !== 1) throw noInvite();

  // The teams of the invite (T-249) go into this same insert: the person joins the company and its teams at once, or not at all. They are
  // labels without a table (Q-62 9), so nothing about them can have gone since the invite; invites.teams has the CHECK of memberships.teams.
  const member = await models.Membership.create({ orgId, userId, role: invite.role, ...fromEnvScope(envScope), teams: [...invite.teams] }, { transaction });
  await record(scope, { action: 'invites.accept', objectType: 'member', objectId: userId, after: { ...memberSnapshot(member), invite_id: invite.id } });
  return { orgId, userId, role: member.role, envScope };
}
