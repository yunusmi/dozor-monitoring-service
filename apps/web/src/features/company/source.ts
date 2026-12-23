import { toClient } from '@dozor/contracts/common';
import { meGet } from '@dozor/contracts/me';
import { Org, orgsMembersList, TransferOwnershipResponse } from '@dozor/contracts/orgs';
import type { useApi } from '../../app/public';

/**
 * Screen X2 "Компания" reads and changes the company through this interface. The HTTP source is typed by the `orgs` schemas of
 * packages/contracts (read tolerantly: `toClient` keeps a value a newer server added as a plain string). The fake source of fake.ts
 * serves tests and the demo mode.
 *
 * What the contract has:
 *   GET   /orgs/{org}               -> Org                        any member
 *   PATCH /orgs/{org}               {name?, timezone?, ai_enabled?, mfa_required?} -> Org   admin (org.settings, org.ai);
 *                                   mfa_required owner only (org.mfa_policy, T-382): sent only when the owner changed it, because the
 *                                   server refuses the field to anyone else even with the stored value
 *   GET   /orgs/{org}/members       -> Member[]                   any member (used to count owners before leaving)
 *   POST  /orgs/{org}/leave         -> 204                        any member (Q-39 16); the last owner is refused by the server
 *   GET   /orgs/{org}/export        -> zip                        owner (a plain download link: the ApiClient reads JSON only)
 *   POST  /orgs/{org}/transfer-ownership {user_id} -> {previous_owner, owner}   owner (T-383): to an admin of every environment;
 *                                   the owner becomes an admin. 409 invalid_state / 404 not_found on body.user_id when the member
 *                                   cannot take it (any more)
 *                                   T-420: plus ONE factor of the owner: current_password (2FA off) or code / backup_code (2FA on).
 *                                   403 invalid_credentials on body.current_password, 400 invalid_code on body.code|backup_code,
 *                                   423 account_locked, 409 invalid_state on the field of the factor to use instead, 409 mfa_required
 *                                   on body.user_id (the company requires 2FA and the new owner has none)
 *   GET   /me                       -> {mfa_enabled, ...}         which factor the dialog asks for (T-420)
 *
 * ASSUMED (not in the contract, one place to change when the backend decides):
 *   1. Usage cards of the mockup: `GET /orgs/{org}/usage` -> {members, pending_invites, services, checks, environments, status_pages}
 *      (whole numbers). A missing or malformed answer is shown as "no data", never as zero.
 *   2. The plan: Dozor is free (README), so there is no plan object; the "Тариф" part is a fixed line "free, no limits on a plan".
 *   3. Leaving the last owner: the server answers 409 (`conflict`, raw code `last_owner` when it says so). The screen refuses before asking
 *      (validateMemberLeave of @dozor/core, from the members list) and also reads that answer.
 *   4. "Вход только через" (SSO) and "Удалить компанию" of the mockup have no endpoint in the contract: not offered here.
 *   5. After leaving, the session is loaded again (the company disappears from the switcher) and the panel goes to its start page.
 *
 * NOT DONE, needs the app: after a rename the company name of the shell (session snapshot) stays old until the next session probe, because
 * app/public.ts exposes no session refresh (T-115 has not put one on main). Use it after `update` when it exists.
 * The API base `/api/v1` of the export link is written in exportHref for the same reason.
 *
 * The company is chosen like every other call: the id of the current company of the session builds the path.
 */
export type CompanyInfo = ReturnType<typeof ORG.parse>;
export type CompanyMember = ReturnType<typeof MEMBERS.parse>[number];

export interface CompanyUsage {
  readonly members: number;
  readonly pendingInvites: number;
  readonly services: number;
  readonly checks: number;
  readonly environments: number;
  readonly statusPages: number;
}

export interface CompanyPatch {
  readonly name?: string;
  readonly timezone?: string;
  readonly aiEnabled?: boolean;
  /** T-382: the company-required second factor; owner only. Left out unless it changes. */
  readonly mfaRequired?: boolean;
}

export interface CompanySource {
  get(signal: AbortSignal): Promise<CompanyInfo>;
  update(patch: CompanyPatch): Promise<CompanyInfo>;
  usage(signal: AbortSignal): Promise<CompanyUsage>;
  listMembers(signal: AbortSignal): Promise<readonly CompanyMember[]>;
  /** `key` is the Idempotency-Key of the user ACTION (the same for every retry of it). */
  leave(key: string): Promise<void>;
  /** T-383: hands the company to `userId`; `key` as for `leave`. T-420: confirmed with one factor of the owner (never stored here). */
  transferOwnership(userId: string, proof: TransferProof, key: string): Promise<TransferResult>;
  /** T-420: whether the signed-in person has the second factor on (`GET /me`), so the dialog asks for a code or for the password. */
  ownSecondFactor(signal: AbortSignal): Promise<boolean>;
}

const ORG = toClient(Org);
const MEMBERS = toClient(orgsMembersList.response);
const TRANSFER = toClient(TransferOwnershipResponse);
const ME = toClient(meGet.response);

/** The factor that confirms a transfer (T-420): exactly one, the strongest the owner has. */
export type TransferFactor = 'password' | 'code' | 'backup_code';
export interface TransferProof {
  readonly factor: TransferFactor;
  readonly value: string;
}

/** The body field of a factor (the same names the server puts into `field` of an error, after `body.`). */
export const FACTOR_FIELD: Readonly<Record<TransferFactor, string>> = { password: 'current_password', code: 'code', backup_code: 'backup_code' };
export type TransferResult = ReturnType<typeof TRANSFER.parse>;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function count(raw: Record<string, unknown>, field: string): number {
  const v = raw[field];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new TypeError(`usage: ${field} is not a count`);
  return v;
}

export function parseUsage(raw: unknown): CompanyUsage {
  if (!isRecord(raw)) throw new TypeError('usage: the answer is not an object');
  return {
    members: count(raw, 'members'),
    pendingInvites: count(raw, 'pending_invites'),
    services: count(raw, 'services'),
    checks: count(raw, 'checks'),
    environments: count(raw, 'environments'),
    statusPages: count(raw, 'status_pages'),
  };
}

export function parseMembers(raw: unknown): CompanyMember[] {
  return [...MEMBERS.parse(isRecord(raw) && 'items' in raw ? raw['items'] : raw)];
}

/** Where the zip of all data is downloaded from (a link, not a fetch). */
export function exportHref(orgId: string): string {
  return `/api/v1/orgs/${encodeURIComponent(orgId)}/export`;
}

export function createHttpCompanySource(api: ReturnType<typeof useApi>, orgId: string): CompanySource {
  const org = `/orgs/${encodeURIComponent(orgId)}`;
  return {
    get: (signal) => api.request({ path: org, signal, parse: (raw) => ORG.parse(raw) }),
    update: (patch) =>
      api.request({
        method: 'PATCH',
        path: org,
        body: {
          ...(patch.name === undefined ? {} : { name: patch.name }),
          ...(patch.timezone === undefined ? {} : { timezone: patch.timezone }),
          ...(patch.aiEnabled === undefined ? {} : { ai_enabled: patch.aiEnabled }),
          ...(patch.mfaRequired === undefined ? {} : { mfa_required: patch.mfaRequired }),
        },
        parse: (raw) => ORG.parse(raw),
      }),
    usage: (signal) => api.request({ path: `${org}/usage`, signal, parse: parseUsage }),
    listMembers: (signal) => api.request({ path: `${org}/members`, signal, parse: parseMembers }),
    leave: (key) => api.request({ method: 'POST', idempotencyKey: key, path: `${org}/leave`, parse: () => undefined }),
    transferOwnership: (userId, proof, key) =>
      api.request({ method: 'POST', idempotencyKey: key, path: `${org}/transfer-ownership`, body: { user_id: userId, [FACTOR_FIELD[proof.factor]]: proof.value }, parse: (raw) => TRANSFER.parse(raw) }),
    ownSecondFactor: (signal) => api.request({ path: '/me', signal, parse: (raw) => ME.parse(raw).mfa_enabled }),
  };
}
