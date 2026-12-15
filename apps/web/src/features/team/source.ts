import { API_TOKEN_SCOPES, toClient } from '@dozor/contracts/common';
import { ApiToken, CreatedApiToken, Invite, Member, orgsApiTokensList, orgsMembersList } from '@dozor/contracts/orgs';
import type { useApi } from '../../app/public';

/**
 * The screens of the team (T1 members with their invites, T2 API tokens) read and change data through this interface. The HTTP source is typed by
 * the `orgs` schemas of packages/contracts (read tolerantly: `toClient` turns an enum value a newer server added into a plain string, so
 * an unknown role is shown as unknown and denied, never a crash). The fake source of fake.ts serves tests and the demo mode.
 *
 * What the contract has (API.md, packages/contracts/src/orgs):
 *   GET    /orgs/{org}/members                      -> Member[]            any member
 *   PATCH  /orgs/{org}/members/{user}               {role?, env_scope?}    admin
 *   DELETE /orgs/{org}/members/{user}                                      admin
 *   POST   /orgs/{org}/invites                      {email, role, env_scope?, teams?} -> Invite   admin
 *          `teams` (T-249): free labels the person joins on acceptance, at most 20 of 1..80 characters; the server collapses repeats.
 *          Sent only when the form names some, so a server of before T-249 (whose body is strict) still takes an invite without teams.
 *          `Invite.teams` is read as [] when a server of before T-249 leaves it out.
 *   GET    /orgs/{org}/api-tokens                   -> ApiToken[]          admin
 *   POST   /orgs/{org}/api-tokens                   {name, scopes, env_scope, expires_at} -> CreatedApiToken (the only answer with `token`)
 *   DELETE /orgs/{org}/api-tokens/{id}                                     admin
 *
 * CONTRACT GAPS (ASSUMED, one place to change when the backend decides; packages/contracts is not edited here):
 *   1. Listing invites:   GET    /orgs/{org}/invites                  -> Invite[]   (admin). Pending = accepted_at null. The list answers
 *                          `{items: Invite[]}` like the other lists of the contract.
 *   2. Resending:         POST   /orgs/{org}/invites/{id}/resend      -> Invite     (admin). New 7-day link, new expires_at.
 *   3. Revoking:          DELETE /orgs/{org}/invites/{id}             -> 204        (admin).
 *   4. Teams of a member are editable on the API (`teams`) but T1 only shows them; no UI for editing them here. An invite names its
 *      teams in the invite form (T-249).
 *   5. `Invite.role` may be `owner` in the schema; the UI shows it but never offers it (AssignableRole).
 *
 * Who may see the members at all is Q-57 (open): the members route is company-level for now, like `view` in @dozor/core rbac.
 * What a token may do is at most what its creator may do (Q-39 item 12, tokenRights of @dozor/core); rules.ts warns from it.
 *
 * The company is chosen like every other call: the id of the current company of the session builds the path.
 */
export type TeamMember = ReturnType<typeof MEMBER.parse>;
export type TeamInvite = ReturnType<typeof INVITE.parse>;
export type TeamToken = ReturnType<typeof TOKEN.parse>;
/** What POST /api-tokens answers: the token without its value, plus the value apart. The value goes to the one dialog that shows it. */
export interface IssuedToken {
  readonly token: TeamToken;
  readonly value: string;
}

export type AssignableRole = 'admin' | 'engineer' | 'viewer';
export const ASSIGNABLE_ROLES: readonly AssignableRole[] = ['admin', 'engineer', 'viewer'];
/** null: every environment of the company. */
export type EnvScope = readonly string[] | null;
export { API_TOKEN_SCOPES };
export type ApiTokenScope = 'checks:write' | 'deploys:write' | 'heartbeat:write' | 'incidents:read' | 'incidents:write' | 'metrics:read' | 'services:write';

export interface InviteInput {
  readonly email: string;
  readonly role: AssignableRole;
  readonly envScope: EnvScope;
  /** The teams the person joins on acceptance (T-249); empty: none. */
  readonly teams: readonly string[];
}
export interface MemberPatch {
  readonly role?: AssignableRole;
  readonly envScope?: EnvScope;
}
export interface TokenInput {
  readonly name: string;
  readonly scopes: readonly ApiTokenScope[];
  readonly envScope: EnvScope;
  /** ISO time, null: no expiry. */
  readonly expiresAt: string | null;
}

/** `key` is the Idempotency-Key of the user ACTION (the same for every retry of it). */
export interface TeamSource {
  listMembers(signal: AbortSignal): Promise<readonly TeamMember[]>;
  updateMember(userId: string, patch: MemberPatch): Promise<TeamMember>;
  removeMember(userId: string): Promise<void>;
  listInvites(signal: AbortSignal): Promise<readonly TeamInvite[]>;
  createInvite(input: InviteInput, key: string): Promise<TeamInvite>;
  resendInvite(id: string, key: string): Promise<TeamInvite>;
  revokeInvite(id: string): Promise<void>;
  listTokens(signal: AbortSignal): Promise<readonly TeamToken[]>;
  createToken(input: TokenInput, key: string): Promise<IssuedToken>;
  revokeToken(id: string): Promise<void>;
}

const MEMBER = toClient(Member);
const INVITE = toClient(Invite);
const TOKEN = toClient(ApiToken);
const CREATED = toClient(CreatedApiToken);
const MEMBERS = toClient(orgsMembersList.response);
const TOKENS = toClient(orgsApiTokensList.response);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A list answers `[...]` or `{items: [...]}`; anything else is an error shown with a retry. */
function rows(raw: unknown): unknown {
  return isRecord(raw) && 'items' in raw ? raw['items'] : raw;
}

export function parseMembers(raw: unknown): TeamMember[] {
  return [...MEMBERS.parse(rows(raw))];
}
export function parseTokens(raw: unknown): TeamToken[] {
  return [...TOKENS.parse(rows(raw))];
}
/** One invite; `teams` left out (a server of before T-249) is read as none. */
export function parseInvite(raw: unknown): TeamInvite {
  return INVITE.parse(isRecord(raw) && !('teams' in raw) ? { ...raw, teams: [] } : raw);
}
export function parseInvites(raw: unknown): TeamInvite[] {
  const list = rows(raw);
  if (!Array.isArray(list)) throw new TypeError('invites: the answer is not a list');
  return list.map(parseInvite);
}

/** The token value lives only in the object this returns; the caller must not put it anywhere but the dialog that shows it. */
export function parseCreatedToken(raw: unknown): IssuedToken {
  const { token, ...rest } = CREATED.parse(raw);
  return { token: TOKEN.parse(rest), value: token };
}

export function createHttpTeamSource(api: ReturnType<typeof useApi>, orgId: string): TeamSource {
  const org = `/orgs/${encodeURIComponent(orgId)}`;
  const id = (value: string): string => encodeURIComponent(value);
  const none = (): void => undefined;
  return {
    listMembers: (signal) => api.request({ path: `${org}/members`, signal, parse: parseMembers }),
    updateMember: (userId, patch) =>
      api.request({
        method: 'PATCH',
        path: `${org}/members/${id(userId)}`,
        body: { ...(patch.role === undefined ? {} : { role: patch.role }), ...(patch.envScope === undefined ? {} : { env_scope: patch.envScope }) },
        parse: (raw) => MEMBER.parse(raw),
      }),
    removeMember: (userId) => api.request({ method: 'DELETE', path: `${org}/members/${id(userId)}`, parse: none }),
    listInvites: (signal) => api.request({ path: `${org}/invites`, signal, parse: parseInvites }),
    createInvite: (input, key) =>
      api.request({
        method: 'POST',
        idempotencyKey: key,
        path: `${org}/invites`,
        body: { email: input.email, role: input.role, env_scope: input.envScope, ...(input.teams.length === 0 ? {} : { teams: [...input.teams] }) },
        parse: parseInvite,
      }),
    resendInvite: (inviteId, key) => api.request({ method: 'POST', idempotencyKey: key, path: `${org}/invites/${id(inviteId)}/resend`, parse: parseInvite }),
    revokeInvite: (inviteId) => api.request({ method: 'DELETE', path: `${org}/invites/${id(inviteId)}`, parse: none }),
    listTokens: (signal) => api.request({ path: `${org}/api-tokens`, signal, parse: parseTokens }),
    createToken: (input, key) =>
      api.request({
        method: 'POST',
        idempotencyKey: key,
        path: `${org}/api-tokens`,
        body: { name: input.name, scopes: input.scopes, env_scope: input.envScope, expires_at: input.expiresAt },
        parse: parseCreatedToken,
      }),
    revokeToken: (tokenId) => api.request({ method: 'DELETE', path: `${org}/api-tokens/${id(tokenId)}`, parse: none }),
  };
}
