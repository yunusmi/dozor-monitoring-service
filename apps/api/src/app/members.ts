// Looking up a person by e-mail address from inside a company (invites, adding members). It runs in the TENANT scope, where the policy
// of `users` shows only members of this company: an address of an account that exists elsewhere and an address that has no account
// give the same answer, null, and the answer carries no name. `db.lookup('email', ...)`, which sees any account, is for sign-in only.
import type { TenantScope } from '@dozor/database/client';
import { loadMember } from '@dozor/database/models/core';
import type { Member } from './context.ts';
import type { ApiModels } from './tokens.ts';

/** The member of THIS company with this address (role and scope, no name), or null whether or not an account exists elsewhere. */
export async function findMemberByEmail(scope: TenantScope<ApiModels>, email: string): Promise<Member | null> {
  const { models, transaction } = scope;
  const user = await models.User.findOne({ where: { email }, attributes: ['id'], transaction });
  if (user === null) return null;
  const member = await loadMember(scope, user.id, 'none');
  return member === null ? null : { userId: member.userId, role: member.role, envScope: member.envScope };
}
