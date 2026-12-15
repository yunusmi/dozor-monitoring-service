// Inviting by e-mail: a link valid for 7 days (core INVITE_TTL_DAYS). Who may invite and with what is core's validateInvite; the stored
// invite is checked again against the sender's rights of that moment when it is accepted (accept.ts, Q-51).
// Every change of the invites of a company (create, resend, revoke, accept) first locks the company row NO KEY UPDATE: they are
// serialised with each other and with the archive of an environment, and two invites to the same new address at once leave one.
import { Controller, Inject } from '@nestjs/common';
import { inviteExpiresAt, validateInvite } from '@dozor/core/config';
import { type Invite as InviteResponse, MAX_INVITES, orgsInvitesCreate, orgsInvitesList, orgsInvitesResend, orgsInvitesRevoke } from '@dozor/contracts/orgs';
import { issueToken } from '@dozor/crypto/tokens';
import { fromEnvScope, toEnvScope } from '@dozor/database/models/core';
import type { TenantScope } from '@dozor/database/client';
import type { z } from 'zod';
import { ApiError, type ApiModels, Ctx, findMemberByEmail, type Member, Route, type RequestContext } from '../../app/index.ts';
import { companyEnvIds, envScopeOf, loadOrg, memberOf, tenantOf, uniqueTeams } from './data.ts';
import { refuse } from './errors.ts';
import { INVITE_DELIVERY, type InviteDelivery, type InviteLocale } from './invite-delivery.ts';
import { assertCompanyLetterBudget, INVITE_COOLDOWN, INVITE_LIMITS, type InviteCooldown, type InviteMailLimits, rateLimited } from './invite-limits.ts';

type InviteRow = InstanceType<ApiModels['Invite']>;

export function inviteResponse(row: InviteRow): z.input<typeof InviteResponse> {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    env_scope: envScopeOf(row),
    teams: [...row.teams],
    expires_at: row.expiresAt.toISOString(),
    accepted_at: row.acceptedAt === null ? null : row.acceptedAt.toISOString(),
  };
}

/**
 * What the audit log keeps of an invite: never the token or its hash, and not the invited address either. The audit is kept 365 days
 * and outlives the invite row (revoked, replaced, retention of 90 days, Q-62 3); an address there would be personal data of somebody
 * who never joined, beyond the reach of the pseudonym rule of Q-62 4 (which replaces names of accounts). The invite id says which
 * invite it was while the row exists; an accepted invite is tied to the user id of the new member by the `invites.accept` entry.
 * The teams (T-249) are kept like those of a member (memberSnapshot): labels of the company, no personal data.
 */
export function inviteSnapshot(row: InviteRow): Record<string, unknown> {
  return { id: row.id, role: row.role, env_scope: toEnvScope(row), teams: [...row.teams], invited_by: row.invitedBy, expires_at: row.expiresAt };
}

const noSuchInvite = (): ApiError => new ApiError('not_found', 'no such invite');

/** The invite of this company that is not accepted, locked for its change; accepted or unknown is not_found (the list never shows them). */
async function openInvite(scope: TenantScope<ApiModels>, id: string): Promise<InviteRow> {
  const { models, transaction } = scope;
  const row = await models.Invite.findOne({ where: { id }, lock: transaction.LOCK.UPDATE, transaction });
  if (row === null || row.acceptedAt !== null) throw noSuchInvite();
  return row;
}

/** The language of the sender for the letter (the invited person has no account yet). */
async function senderLocale(scope: TenantScope<ApiModels>, userId: string): Promise<InviteLocale> {
  const user = await scope.models.User.findOne({ where: { id: userId }, attributes: ['locale'], transaction: scope.transaction });
  return user?.locale === 'en' ? 'en' : 'ru';
}

/** Core's rules for inviting `email` with `role` and `envScope` by `actor` now: an existing member, roles, environments. */
async function checkInvite(scope: TenantScope<ApiModels>, actor: Member, email: string, role: string, envScope: readonly string[] | null): Promise<void> {
  const existing = await findMemberByEmail(scope, email);
  refuse(validateInvite(actor, role, envScope, existing?.role ?? null, await companyEnvIds(scope)));
}

@Controller()
export class InvitesController {
  constructor(
    @Inject(INVITE_DELIVERY) private readonly delivery: InviteDelivery,
    @Inject(INVITE_LIMITS) private readonly limits: InviteMailLimits,
    @Inject(INVITE_COOLDOWN) private readonly cooldown: InviteCooldown,
  ) {}

  /**
   * The letter budget (invite-limits.ts): the company's 24 hours first (read only), then the address limits, which reserve this letter.
   * The caller gives the reservation back (`release`) when the request fails: a refused or rolled back request burns nothing.
   */
  async #mayMail(scope: TenantScope<ApiModels>, orgId: string, email: string, now: Date): Promise<() => void> {
    await assertCompanyLetterBudget(scope, this.limits, now);
    const taken = this.cooldown.take(orgId, email, now.getTime());
    if (taken.ok) return taken.release;
    throw rateLimited(
      taken.wait,
      taken.why === 'cooldown' ? 'an invite was just sent to this address, try again in a minute' : 'this address got too many invites today, try again later',
    );
  }

  /** Runs `work` after the letter was reserved; if it throws (409, a failed insert: the transaction rolls back) the reservation is returned. */
  async #reserved<T>(release: () => void, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Not accepted (pending and expired), newest first. Revoked and replaced invites are deleted, so they are not listed. */
  @Route(orgsInvitesList)
  async list(@Ctx() ctx: RequestContext<typeof orgsInvitesList>): Promise<unknown> {
    const { models, transaction } = tenantOf(ctx);
    const rows = await models.Invite.findAll({
      where: { acceptedAt: null },
      order: [
        ['createdAt', 'DESC'],
        ['id', 'DESC'],
      ],
      limit: MAX_INVITES,
      transaction,
    });
    return rows.map(inviteResponse);
  }

  @Route(orgsInvitesCreate)
  async create(@Ctx() ctx: RequestContext<typeof orgsInvitesCreate>): Promise<unknown> {
    const scope = tenantOf(ctx);
    const actor = memberOf(ctx);
    const { email, role } = ctx.body;
    const envScope = ctx.body.env_scope ?? null;
    // Free labels (Q-62 9): bounded by the contract and the CHECK of the column, repeats collapsed as for a member PATCH.
    const teams = uniqueTeams(ctx.body.teams ?? []);
    // The company row first (NO KEY UPDATE: foreign-key inserts are not blocked). A lock on the invites of the address locks nothing
    // when there are none, so two invites to the same new address at once would both stay. An advisory lock per (company, address)
    // would be narrower, but the statement filter of @dozor/database refuses advisory locks.
    await loadOrg(scope, 'change');
    await checkInvite(scope, actor, email, role, envScope);
    const release = await this.#mayMail(scope, scope.orgId, email, ctx.now);
    return this.#reserved(release, () => this.#create(ctx, actor, { email, role, envScope, teams }));
  }

  async #create(
    ctx: RequestContext<typeof orgsInvitesCreate>,
    actor: Member,
    { email, role, envScope, teams }: { email: string; role: 'admin' | 'engineer' | 'viewer'; envScope: readonly string[] | null; teams: string[] },
  ): Promise<unknown> {
    const scope = tenantOf(ctx);
    const { models, transaction, orgId } = scope;
    // A new invite to the same address replaces the ones not accepted (the link that was lost is useless, the new one counts): they
    // are deleted, so the list shows one invite per address and the old link answers like an unknown one.
    const replaced = await models.Invite.findAll({ where: { email, acceptedAt: null }, lock: transaction.LOCK.UPDATE, transaction });
    for (const old of replaced) {
      await models.Invite.destroy({ where: { id: old.id }, transaction });
      await ctx.audit.record({ action: 'orgs.invites.replace', objectType: 'invite', objectId: old.id, before: inviteSnapshot(old) });
    }

    const issued = issueToken('invite');
    const row = await models.Invite.create(
      { orgId, email, role, ...fromEnvScope(envScope), teams, invitedBy: actor.userId, tokenHash: issued.hash, expiresAt: new Date(inviteExpiresAt(ctx.now.getTime())) },
      { transaction },
    );
    await ctx.audit.record({ objectType: 'invite', objectId: row.id, after: inviteSnapshot(row) });
    const locale = await senderLocale(scope, actor.userId);
    await this.delivery.deliver(scope, { inviteId: row.id, locale, token: issued.token });
    return inviteResponse(row);
  }

  /**
   * A new link for an invite that is not accepted: a new token (the old link stops working at once) and 7 days from now. The one who
   * resends becomes the sender: the invite is checked again against THEIR rights now (core validateInvite with the stored role and
   * scope), and accepting it later checks their rights of that moment (Q-51), so an invite whose first sender left works again. The
   * id stays; `invited_by` has no UPDATE grant, so the row is replaced (delete and insert with the same id, in this transaction).
   */
  @Route(orgsInvitesResend)
  async resend(@Ctx() ctx: RequestContext<typeof orgsInvitesResend>): Promise<unknown> {
    const scope = tenantOf(ctx);
    const actor = memberOf(ctx);
    await loadOrg(scope, 'change');
    const old = await openInvite(scope, ctx.params.id);
    const stored = toEnvScope(old);
    await checkInvite(scope, actor, old.email, old.role, stored);
    const release = await this.#mayMail(scope, scope.orgId, old.email, ctx.now);
    return this.#reserved(release, () => this.#resend(ctx, actor, old, stored));
  }

  async #resend(ctx: RequestContext<typeof orgsInvitesResend>, actor: Member, old: InviteRow, stored: ReturnType<typeof toEnvScope>): Promise<unknown> {
    const scope = tenantOf(ctx);
    const { models, transaction, orgId } = scope;
    const before = inviteSnapshot(old);
    const issued = issueToken('invite');
    await models.Invite.destroy({ where: { id: old.id }, transaction });
    const row = await models.Invite.create(
      // The teams stay as they were made (T-249): a resend changes the link, the sender and the expiry, nothing the person gets.
      {
        orgId,
        id: old.id,
        email: old.email,
        role: old.role,
        ...fromEnvScope(stored),
        teams: [...old.teams],
        invitedBy: actor.userId,
        tokenHash: issued.hash,
        expiresAt: new Date(inviteExpiresAt(ctx.now.getTime())),
      },
      { transaction },
    );
    await ctx.audit.record({ objectType: 'invite', objectId: row.id, before, after: inviteSnapshot(row) });
    const locale = await senderLocale(scope, actor.userId);
    await this.delivery.deliver(scope, { inviteId: row.id, locale, token: issued.token });
    return inviteResponse(row);
  }

  /** The invite is deleted: its link answers like an unknown one. An accepted invite is a member now (removed as a member). */
  @Route(orgsInvitesRevoke)
  async revoke(@Ctx() ctx: RequestContext<typeof orgsInvitesRevoke>): Promise<undefined> {
    const scope = tenantOf(ctx);
    await loadOrg(scope, 'change');
    const row = await openInvite(scope, ctx.params.id);
    await scope.models.Invite.destroy({ where: { id: row.id }, transaction: scope.transaction });
    await ctx.audit.record({ objectType: 'invite', objectId: row.id, before: inviteSnapshot(row) });
    return undefined;
  }
}
