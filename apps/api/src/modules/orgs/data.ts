// Reads of the orgs module inside the transaction of the request, and the shapes the contract answers with.
import type { Member as MemberResponse, Org as OrgResponse } from '@dozor/contracts/orgs';
import type { Scope, TenantScope } from '@dozor/database/client';
import { toEnvScope } from '@dozor/database/models/core';
import type { z } from 'zod';
import { FoundationError, type ApiModels, type Member, type RequestContext } from '../../app/index.ts';

type ModelScope = Pick<Scope<ApiModels>, 'models' | 'transaction'>;
type OrgRow = InstanceType<ApiModels['Org']>;
type MembershipRow = InstanceType<ApiModels['Membership']>;

/** The stored scope as the contract answers it: null for every environment, else a list of its own. */
export function envScopeOf(row: { readonly scopeKind: unknown; readonly envScope: unknown }): string[] | null {
  const scope = toEnvScope(row);
  return scope === null ? null : [...scope];
}

/** The tenant scope of a company route; its absence is a defect of the route, never of the request. */
export function tenantOf(ctx: RequestContext): TenantScope<ApiModels> {
  if (ctx.tenant === null) throw new FoundationError('a company route runs in a tenant scope');
  return ctx.tenant;
}

/** The acting member (read by the pipeline in this transaction, with a share lock for a change). */
export function memberOf(ctx: RequestContext): Member {
  if (ctx.member === null) throw new FoundationError('a member route has a member');
  return ctx.member;
}

/**
 * Every live environment of the company now (the policy shows only this company). An archived one is left out in SQL (Q-65, T-238):
 * a member PATCH or an invite that adds it to a scope is refused by core as an unknown environment (400 validation_failed on
 * body.env_scope) before the database trigger (check_env_refs, 23503) would refuse the write. An id the member already has stays
 * allowed (core `unknownEnvs` checks the added ones only, as the trigger does), so a restore brings it back.
 */
export async function companyEnvIds(scope: ModelScope): Promise<string[]> {
  const rows = await scope.models.Environment.findAll({ attributes: ['id'], where: { archivedAt: null }, order: [['id', 'ASC']], transaction: scope.transaction });
  return rows.map((row) => row.id);
}

/**
 * Row locks of this module. NO KEY UPDATE for a change of columns that are no key: it serialises the writers of the row exactly like
 * FOR UPDATE, but does not conflict with the FOR KEY SHARE that every foreign-key insert takes (audit_log, idempotency_keys and
 * invites reference orgs and memberships), so the other writes of the company do not queue behind it. FOR UPDATE only for a DELETE.
 */
export type RowLock = 'none' | 'change' | 'delete';

type LockMode = ModelScope['transaction']['LOCK'][keyof ModelScope['transaction']['LOCK']];

function lockOf(scope: ModelScope, lock: RowLock): { lock?: LockMode } {
  if (lock === 'none') return {};
  return { lock: lock === 'delete' ? scope.transaction.LOCK.UPDATE : scope.transaction.LOCK.NO_KEY_UPDATE };
}

/**
 * The number of owners, read in the transaction that writes the change. `lock`: the owner rows are locked FOR NO KEY UPDATE (in the
 * order of their ids), so no other transaction can demote or remove an owner until this one ends; needed whenever the change takes an
 * owner away. Two owners changing at once: one of them waits, or Postgres ends one with a deadlock (409, try again).
 */
export async function ownerCount(scope: ModelScope, lock: boolean): Promise<number> {
  const { models, transaction } = scope;
  if (!lock) return models.Membership.count({ where: { role: 'owner' }, transaction });
  const rows = await models.Membership.findAll({
    where: { role: 'owner' },
    attributes: ['userId'],
    order: [['userId', 'ASC']],
    lock: transaction.LOCK.NO_KEY_UPDATE,
    transaction,
  });
  return rows.length;
}

export function orgResponse(row: OrgRow, mfaRequired: boolean): z.input<typeof OrgResponse> {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    region: row.region,
    timezone: row.timezone,
    ai_enabled: row.aiEnabled,
    created_at: row.createdAt.toISOString(),
    mfa_required: mfaRequired,
  };
}

/**
 * Sets `org_settings.mfa_required` (T-382). The caller holds the company row NO KEY UPDATE (loadOrg 'change'), which serialises every
 * change of the settings, so the missing row of an older company is inserted here without a race (the INSERT takes FOR KEY SHARE on
 * the company row, which does not conflict with the caller's own lock).
 */
export async function storeMfaRequired(scope: TenantScope<ApiModels>, mfaRequired: boolean): Promise<void> {
  const { models, transaction, orgId } = scope;
  const [updated] = await models.OrgSettings.update({ mfaRequired }, { where: { orgId }, transaction });
  if (updated === 0) await models.OrgSettings.create({ orgId, mfaRequired }, { transaction });
}

/** The company of the scope; a missing row inside its own tenant scope is a defect (the pipeline resolved it). */
export async function loadOrg(scope: TenantScope<ApiModels>, lock: Exclude<RowLock, 'delete'>): Promise<OrgRow> {
  const row = await scope.models.Org.findOne({ where: { id: scope.orgId }, transaction: scope.transaction, ...lockOf(scope, lock) });
  if (row === null) throw new FoundationError('the company of the scope has no row');
  return row;
}

/** A membership row of this company, locked for a change or a deletion; null when the person is not a member. */
export function findMembership(scope: ModelScope, userId: string, lock: RowLock): Promise<MembershipRow | null> {
  return scope.models.Membership.findOne({ where: { userId }, transaction: scope.transaction, ...lockOf(scope, lock) });
}

/**
 * Teams as sent, without repeats (the order of the first occurrence is kept): the one normaliser of the teams of a member PATCH and of
 * an invite (T-249). Exact labels: `SRE` and `sre` are two teams, as they are two labels in the database.
 */
export function uniqueTeams(teams: readonly string[]): string[] {
  return [...new Set(teams)];
}

/** What the audit log keeps of a membership: no name, no address (the user id says who). */
export function memberSnapshot(row: MembershipRow): Record<string, unknown> {
  return { user_id: row.userId, role: row.role, env_scope: toEnvScope(row), teams: [...row.teams] };
}

/** Members with the address and the name of their accounts (the policy of `users` shows the members of this company only). */
export async function memberResponses(scope: ModelScope, rows: readonly MembershipRow[]): Promise<z.input<typeof MemberResponse>[]> {
  if (rows.length === 0) return [];
  const users = await scope.models.User.findAll({
    where: { id: rows.map((row) => row.userId) },
    attributes: ['id', 'email', 'name'],
    transaction: scope.transaction,
  });
  const byId = new Map(users.map((user) => [user.id, user]));
  return rows.map((row) => {
    const user = byId.get(row.userId);
    if (user === undefined) throw new FoundationError('a member without a visible account');
    return { user_id: row.userId, email: user.email, name: user.name, role: row.role, env_scope: envScopeOf(row), teams: [...row.teams] };
  });
}
