// Company-required second factor (T-382; BUSINESS_LOGIC 1: 2FA is optional for the person and "may become a mandatory policy of the
// company"; org_settings.mfa_required). The reuse of what sign-in has: the second factor is the TOTP of /me/mfa (user_credentials
// .totp_enabled_at); the refusal is the error code `mfa_required` of the contract, answered 403 by the request pipeline (app/pipeline.ts):
// the session is valid, the company is closed to it until the person switches TOTP on (A3), which the account routes (/me/mfa/setup,
// /me/mfa/enable) still allow.
//
// The pipeline imports this file, and app/index.ts re-exports the pipeline: so this file imports TYPES only from app/ (no runtime cycle).
//
// org_settings is read in the tenant scope of the request (tenant policy). user_credentials is NOT: the tenant scope of a company request
// carries no app.user_id (that would open every account table of the person, sessions and secrets included, to every company handler),
// and a second connection beside the tenant one would be hold-and-wait on the pool (many requests holding one, each waiting for
// another, starve every tenant). The session authenticator reads TOTP in the account scope it opens anyway (sessions.ts) and puts it
// on the principal (`secondFactor`); the checks take it from there. Never acquire a connection while holding one.
import type { TenantScope, UserScope } from '@dozor/database/client';
import type { ApiModels, Principal } from '../../app/index.ts';

/**
 * OPEN product point (T-382): whether the requirement binds the owners too.
 *   - `required`: every member, owners included (BUSINESS_LOGIC 1 calls it a policy of the company, with no exception named);
 *   - `exempt`: owners keep using the company without a second factor (so the requirement can never lock the owners out).
 */
export type OwnersUnderCompanyMfa = 'required' | 'exempt';
export const OWNERS_UNDER_COMPANY_MFA: readonly OwnersUnderCompanyMfa[] = ['required', 'exempt'];

/**
 * OPEN product point (T-382): sessions that exist when the owner switches the requirement on. Only `none` (the next request of such a
 * session to the company is refused) can be built today: a grace period needs the time of the switch, and org_settings keeps no such
 * column (`updated_at` moves with every other setting too). A grace is a migration first.
 */
export type ExistingSessionGrace = 'none';
export const EXISTING_SESSION_GRACES: readonly ExistingSessionGrace[] = ['none'];

export interface CompanyMfaPolicy {
  readonly owners: OwnersUnderCompanyMfa;
  readonly grace: ExistingSessionGrace;
}

/** INTERIM (T-382): every member, owners included, from the next request on. */
export const SHIPPED_COMPANY_MFA: CompanyMfaPolicy = { owners: 'required', grace: 'none' };

/** The policy as given; anything else refuses to start (there is no default to fall back on). */
export function checkCompanyMfaPolicy(policy: CompanyMfaPolicy): CompanyMfaPolicy {
  if (!OWNERS_UNDER_COMPANY_MFA.includes(policy.owners)) throw new Error('auth: company MFA owners is required or exempt');
  if (!EXISTING_SESSION_GRACES.includes(policy.grace)) throw new Error('auth: company MFA grace is none');
  return policy;
}

/** `org_settings.mfa_required` of the company of the scope. A company without a settings row has the default of the column (false). */
export async function loadMfaRequired(scope: TenantScope<ApiModels>): Promise<boolean> {
  const row = await scope.models.OrgSettings.findOne({ where: { orgId: scope.orgId }, attributes: ['orgId', 'mfaRequired'], transaction: scope.transaction });
  return row !== null && row.mfaRequired;
}

/**
 * Whether the person has a second factor switched on (TOTP enabled), in their account scope (only their own row is visible, `self`
 * policy). Called by the session authenticator inside the scope it already holds.
 */
export async function hasSecondFactor(scope: Pick<UserScope<ApiModels>, 'models' | 'transaction'>, userId: string): Promise<boolean> {
  const row = await scope.models.UserCredential.findOne({ where: { userId }, attributes: ['userId', 'totpEnabledAt'], transaction: scope.transaction });
  // A value the read did not bring (undefined) counts as none: fail closed.
  return row !== null && row.totpEnabledAt != null;
}

/** The second factor a principal was authenticated with: only a person's, and only when the authenticator said so (fail closed). */
export function secondFactorOf(principal: Principal): boolean {
  return principal.kind === 'user' && principal.secondFactor === true;
}

export interface CompanyMfaFacts {
  readonly required: boolean;
  readonly role: string;
  readonly secondFactor: boolean;
}

/** Pure: whether a member is refused the company. An unknown role is never treated as an owner. */
export function companyMfaRefused(facts: CompanyMfaFacts, policy: CompanyMfaPolicy): boolean {
  if (!facts.required || facts.secondFactor) return false;
  return !(policy.owners === 'exempt' && facts.role === 'owner');
}

/**
 * The check of one request of a member to a company: true when the member is refused. One primary-key read of the requirement in the
 * transaction of the request; `secondFactor` comes from the authentication (secondFactorOf), so no other connection is taken.
 */
export async function companySecondFactorMissing(
  scope: TenantScope<ApiModels>,
  member: { readonly role: string },
  policy: CompanyMfaPolicy,
  secondFactor: boolean,
): Promise<boolean> {
  const required = await loadMfaRequired(scope);
  if (!required) return false;
  return companyMfaRefused({ required, role: member.role, secondFactor }, policy);
}
