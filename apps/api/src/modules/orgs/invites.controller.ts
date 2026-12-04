// Inviting by e-mail: a link valid for 7 days (core INVITE_TTL_DAYS). Who may invite and with what is core's validateInvite; the stored
// invite is checked again against the sender's rights of that moment when it is accepted (accept.ts, Q-51).
import { Controller, Inject } from '@nestjs/common';
import { inviteExpiresAt, validateInvite } from '@dozor/core/config';
import { type Invite as InviteResponse, orgsInvitesCreate } from '@dozor/contracts/orgs';
import { issueToken } from '@dozor/crypto/tokens';
import { fromEnvScope, toEnvScope } from '@dozor/database/models/core';
import type { z } from 'zod';
import { type ApiModels, Ctx, findMemberByEmail, Route, type RequestContext } from '../../app/index.ts';
import { companyEnvIds, envScopeOf, loadOrg, memberOf, tenantOf } from './data.ts';
import { refuse } from './errors.ts';
import { INVITE_DELIVERY, type InviteDelivery } from './invite-delivery.ts';

type InviteRow = InstanceType<ApiModels['Invite']>;

export function inviteResponse(row: InviteRow): z.input<typeof InviteResponse> {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    env_scope: envScopeOf(row),
    expires_at: row.expiresAt.toISOString(),
    accepted_at: row.acceptedAt === null ? null : row.acceptedAt.toISOString(),
  };
}

/** What the audit log keeps of an invite (never the token or its hash). */
export function inviteSnapshot(row: InviteRow): Record<string, unknown> {
  return { id: row.id, email: row.email, role: row.role, env_scope: toEnvScope(row), invited_by: row.invitedBy, expires_at: row.expiresAt };
}

@Controller()
export class InvitesController {
  constructor(@Inject(INVITE_DELIVERY) private readonly delivery: InviteDelivery) {}

  @Route(orgsInvitesCreate, { action: 'members.manage' })
  async create(@Ctx() ctx: RequestContext<typeof orgsInvitesCreate>): Promise<unknown> {
    const scope = tenantOf(ctx);
    const actor = memberOf(ctx);
    const { email, role } = ctx.body;
    const envScope = ctx.body.env_scope ?? null;
    // Invites of a company are serialised on its row (NO KEY UPDATE: foreign-key inserts are not blocked). A lock on the pending rows
    // below locks nothing when there are none, so two invites to the same new address at once would both stay pending. An advisory
    // lock per (company, address) would be narrower, but the statement filter of @dozor/database refuses advisory locks.
    await loadOrg(scope, 'change');
    const existing = await findMemberByEmail(scope, email);
    refuse(validateInvite(actor, role, envScope, existing?.role ?? null, await companyEnvIds(scope)));

    const { models, transaction, orgId } = scope;
    // A new invite to the same address replaces the pending ones: they expire now (the link that was lost is useless, the new one counts).
    const pending = await models.Invite.findAll({ where: { email, acceptedAt: null }, lock: transaction.LOCK.UPDATE, transaction });
    for (const old of pending) {
      if (old.expiresAt.getTime() <= ctx.now.getTime()) continue;
      const before = inviteSnapshot(old);
      await models.Invite.update({ expiresAt: ctx.now }, { where: { id: old.id }, transaction });
      await ctx.audit.record({ action: 'orgs.invites.replace', objectType: 'invite', objectId: old.id, before, after: { ...before, expires_at: ctx.now } });
    }

    const issued = issueToken('invite');
    const row = await models.Invite.create(
      {
        orgId,
        email,
        role,
        ...fromEnvScope(envScope),
        invitedBy: actor.userId,
        tokenHash: issued.hash,
        expiresAt: new Date(inviteExpiresAt(ctx.now.getTime())),
      },
      { transaction },
    );
    await ctx.audit.record({ objectType: 'invite', objectId: row.id, after: inviteSnapshot(row) });
    await this.delivery.deliver(scope, { inviteId: row.id, email: row.email, expiresAt: row.expiresAt, invitedBy: actor.userId, token: issued.token });
    return inviteResponse(row);
  }
}
