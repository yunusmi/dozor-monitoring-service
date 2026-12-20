// The preview of an invite link (`GET /invites/{token}`, web A5): the part that belongs to the company. It runs in the tenant scope of
// the invite's company (no account yet, so no app.user_id) after the hash lookup of the token (accept.controller.ts), and reads only:
// the invite row again with its hash compared (inviteOfToken), the rules of an acceptance now (usableScope: expired, used, sender
// without the right to invite, no environment left), then what the screen shows. No locks; this code writes nothing and records no
// audit entry. The transaction itself is an ordinary one: @dozor/database has no read-only option for a tenant scope.
// The preview does not know who will accept: for an address that is a member already it shows a usable invite, and the acceptance
// then answers already_member (409).
// The answer carries no id, no token or hash and no address of the sender; the invited address is shown in full or masked as the
// module is configured (PreviewEmail).
import type { InvitePreview } from '@dozor/contracts/orgs';
import type { TenantScope } from '@dozor/database/client';
import type { z } from 'zod';
import type { ApiModels } from '../../app/index.ts';
import { inviteOfToken, usableScope } from './accept.ts';
import { loadOrg } from './data.ts';

/**
 * How the preview shows the invited address. OPEN product point (T-250): `full` lets web A5 show the address of the new account in its
 * read-only field and check the password against it; `masked` (`a***@example.com`) shows a stranger who got hold of the link less, but
 * the link alone also accepts the invite, which then names the address anyway. The module is given one explicitly (module.ts).
 */
export type PreviewEmail = 'full' | 'masked';
export const PREVIEW_EMAIL_MODES: readonly PreviewEmail[] = ['full', 'masked'];

/** The first character of the local part, then `***`, then the domain as it is. Anything without a local part is `***`. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  const [first = ''] = Array.from(email.slice(0, at));
  return `${first}***${email.slice(at)}`;
}

export async function previewInvite(
  scope: TenantScope<ApiModels>,
  inviteId: string,
  tokenHash: Uint8Array,
  now: Date,
  emailMode: PreviewEmail,
): Promise<z.input<typeof InvitePreview>> {
  const { models, transaction } = scope;
  const invite = await inviteOfToken(scope, inviteId, tokenHash, 'read');
  const envScope = await usableScope(scope, invite, null, now, 'read');
  const org = await loadOrg(scope, 'none');
  // usableScope refused an invite without a sender (Q-51), so the sender is a member here and the policy of `users` shows their account.
  const inviter = invite.invitedBy === null ? null : await models.User.findOne({ where: { id: invite.invitedBy }, attributes: ['name'], transaction });
  return {
    org_name: org.name,
    email: emailMode === 'masked' ? maskEmail(invite.email) : invite.email,
    role: invite.role,
    env_scope: envScope === null ? null : await environmentNames(scope, envScope),
    inviter_name: inviter?.name ?? null,
    teams: [...invite.teams],
    expires_at: invite.expiresAt.toISOString(),
  };
}

/**
 * The names of the environments of a limited scope, in the order of the scope. An archived one (Q-65, kept in the scope for its restore)
 * grants nothing until it is restored, so it is not shown.
 */
async function environmentNames(scope: TenantScope<ApiModels>, envScope: readonly string[]): Promise<string[]> {
  const rows = await scope.models.Environment.findAll({ where: { id: [...envScope] }, attributes: ['id', 'name', 'archivedAt'], transaction: scope.transaction });
  const names = new Map(rows.filter((row) => row.archivedAt === null).map((row) => [row.id, row.name]));
  return envScope.flatMap((id) => names.get(id.toLowerCase()) ?? []);
}
