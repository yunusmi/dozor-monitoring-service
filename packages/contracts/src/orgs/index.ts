import { z } from 'zod';
import {
  API_TOKEN_SCOPES,
  ApiTokenScope,
  AuditSource,
  BackupCode,
  Email,
  EnvKey,
  EnvScope,
  IanaTimeZone,
  JsonPayload,
  LIMITS,
  MAX_ENV_SCOPE,
  NONE,
  Name,
  NewPassword,
  NoContent,
  OrgRef,
  Page,
  PASSWORD_MAX_LENGTH,
  pageQueryShape,
  Region,
  Role,
  SessionResponse,
  SixDigitCode,
  Slug,
  Timestamp,
  USER,
  Uuid,
  defineEndpoint,
  list,
  text,
  PUBLIC,
} from '../common/index.ts';

export const Org = z.object({
  id: Uuid,
  name: Name,
  slug: Slug,
  region: Region,
  timezone: IanaTimeZone,
  ai_enabled: z.boolean(),
  created_at: Timestamp,
  /**
   * T-382 (BUSINESS_LOGIC 1: 2FA "may become a mandatory policy of the company"; org_settings.mfa_required): every member must have
   * the second factor (TOTP) switched on to use the company. Changed by the owner only (core `org.mfa_policy`).
   */
  mfa_required: z.boolean(),
});

export const MAX_ENVIRONMENTS_AT_CREATE = LIMITS.environments;
/** The owner is never assigned by an invite or a role change: ownership is transferred (`orgsTransferOwnership`, T-383). */
export const AssignableRole = z.enum(['admin', 'engineer', 'viewer']);
export const OrgEnvironmentInput = z.strictObject({ name: Name, key: EnvKey });
/** `POST /orgs`: the region is chosen once and cannot be changed afterwards (it is absent from the update body). */
export const PRODUCTION_KEY = 'production';
export const CreateOrgRequest = z
  .strictObject({
    name: Name,
    region: Region,
    timezone: IanaTimeZone,
    environments: z.array(OrgEnvironmentInput).min(1).max(MAX_ENVIRONMENTS_AT_CREATE),
  })
  .check(
    z.refine((o) => o.environments.some((e) => e.key === PRODUCTION_KEY), { message: 'production is mandatory', path: ['environments'] }),
    z.refine((o) => new Set(o.environments.map((e) => e.key)).size === o.environments.length, { message: 'environment keys must be unique', path: ['environments'] }),
  );
/**
 * `mfa_required` (T-382): owner only (core `org.mfa_policy`); sent by anyone else, also with the stored value, it is 403 `forbidden`
 * on `body.mfa_required`, like `ai_enabled` for a role without `org.ai`. Switching it on may need the owner's own second factor
 * first (409 `invalid_state` on `body.mfa_required`; a setting of the server, see the orgs module of the API).
 */
export const UpdateOrgRequest = z.strictObject({
  name: Name.optional(),
  timezone: IanaTimeZone.optional(),
  ai_enabled: z.boolean().optional(),
  mfa_required: z.boolean().optional(),
});

export const OrgParams = z.strictObject({ org: OrgRef });

/**
 * Teams of a member or of an invite: free labels (memberships.teams, invites.teams), no table of teams and no ids (Q-62 9). At most
 * `MAX_TEAMS`, each 1 to 80 characters and not blank, as the CHECK of both columns. The API stores them without repeats (the first
 * occurrence is kept, the order of the request otherwise), so a request with a repeat is accepted and answered without it.
 */
export const MAX_TEAMS = 20;
export const TeamsInput = z.array(text(80, 1)).max(MAX_TEAMS);
/** Teams as answered. */
export const Teams = list(text(80), MAX_TEAMS);

export const Member = z.object({
  user_id: Uuid,
  email: Email,
  name: text(120).nullable(),
  role: Role,
  env_scope: EnvScope,
  teams: Teams,
});
export const UpdateMemberRequest = z.strictObject({
  role: AssignableRole.optional(),
  env_scope: EnvScope.optional(),
  teams: TeamsInput.optional(),
});

/**
 * `teams` (T-249): the teams the person joins when they accept; left out or empty: none. Fixed with the invite (a resend keeps them).
 */
export const InviteRequest = z.strictObject({ email: Email, role: AssignableRole, env_scope: EnvScope.optional(), teams: TeamsInput.optional() });
export const Invite = z.object({
  id: Uuid,
  email: Email,
  role: Role,
  env_scope: EnvScope,
  /** T-249: the teams of the invite, without repeats; an empty list when it names none (also every invite made before T-249). */
  teams: Teams,
  expires_at: Timestamp,
  accepted_at: Timestamp.nullable(),
});
/**
 * Without a session: `name` and `password` make the account of the invited address (the address is the invite's, not editable). Signed in
 * (session cookie or access token) as the invited address: both are left out, the invite joins that account.
 */
export const AcceptInviteRequest = z.strictObject({ name: Name.optional(), password: NewPassword.optional() });

/** The invite link as it is written in the letter; the same bound as the accept route. */
export const InviteTokenParams = z.strictObject({ token: text(512, 1) });
/**
 * `GET /invites/{token}`: what a usable link offers before it is accepted (web A5). Only what that screen shows: no ids, no token or
 * hash, no address of the sender.
 *   - `email`: the invited address (the account it makes); in full, or masked like `a***@example.com`, as the server is configured
 *     (open product point, see the orgs module of the API). Masked it is not an address, hence a plain bounded text.
 *   - `env_scope`: the NAMES of the environments the invite is limited to (null: every environment), not their ids.
 *   - `inviter_name`: the display name of the person who sent it; null when their account has none.
 *   - `teams` (T-249): the teams the person joins (labels, shown as they are stored); an empty list when the invite names none.
 */
export const InvitePreview = z.object({
  org_name: Name,
  email: text(254, 1),
  role: Role,
  env_scope: list(Name, MAX_ENV_SCOPE).nullable(),
  inviter_name: text(120).nullable(),
  teams: Teams,
  expires_at: Timestamp,
});

export const ApiToken = z.object({
  id: Uuid,
  name: Name,
  scopes: list(ApiTokenScope, API_TOKEN_SCOPES.length),
  env_scope: EnvScope,
  expires_at: Timestamp.nullable(),
  last_used_at: Timestamp.nullable(),
  /** Null when the person who created the token has left the company. */
  created_by: Uuid.nullable(),
  /** First characters of the token so that it can be recognised in the list. The token itself is never shown again. */
  prefix: text(32),
});
export const CreateApiTokenRequest = z.strictObject({
  name: Name,
  scopes: z.array(ApiTokenScope).min(1).max(API_TOKEN_SCOPES.length),
  env_scope: EnvScope,
  expires_at: Timestamp.nullable(),
});
/** The only response that carries the token value: once, at creation. */
export const CreatedApiToken = ApiToken.extend({ token: text(256, 1) });

export const AUDIT_ACTOR_TYPES = ['user', 'token', 'system'] as const;
export const AuditEntry = z.object({
  id: Uuid,
  actor_type: z.enum(AUDIT_ACTOR_TYPES),
  actor_id: Uuid.nullable(),
  action: text(100, 1),
  object_type: text(100, 1),
  object_id: text(200).nullable(),
  env_id: Uuid.nullable(),
  diff: JsonPayload.nullable(),
  source: AuditSource,
  at: Timestamp,
});
export const AUDIT_FORMATS = ['json', 'csv'] as const;
export const AuditQuery = z.strictObject({
  ...pageQueryShape,
  actor: Uuid.optional(),
  object: text(200, 1).optional(),
  env: Uuid.optional(),
  from: Timestamp.optional(),
  to: Timestamp.optional(),
  format: z.enum(AUDIT_FORMATS).default('json'),
});

/** Create a company */
export const orgsCreate = defineEndpoint({ ...NONE, id: 'orgs.create', minRole: 'user', method: 'POST', path: '/api/v1/orgs', auth: USER, body: CreateOrgRequest, response: Org, summary: 'Create a company' });

/** Company */
export const orgsGet = defineEndpoint({ ...NONE, id: 'orgs.get', action: 'view', method: 'GET', path: '/api/v1/orgs/{org}', auth: USER, params: OrgParams, response: Org, summary: 'Company' });

/** Change company settings */
export const orgsUpdate = defineEndpoint({ ...NONE, id: 'orgs.update', action: 'org.settings', minRole: 'admin', method: 'PATCH', path: '/api/v1/orgs/{org}', auth: USER, params: OrgParams, body: UpdateOrgRequest, response: Org, summary: 'Change company settings' });

/** Members */
export const orgsMembersList = defineEndpoint({ ...NONE, id: 'orgs.members.list', action: 'view', method: 'GET', path: '/api/v1/orgs/{org}/members', auth: USER, params: OrgParams, response: list(Member, 1000), summary: 'Members' });

/** Change role, environment scope, teams of a member */
export const orgsMembersUpdate = defineEndpoint({
    ...NONE,
    id: 'orgs.members.update', action: 'roles.manage', minRole: 'admin',
    method: 'PATCH',
    path: '/api/v1/orgs/{org}/members/{user}',
    auth: USER,
    params: z.strictObject({ org: OrgRef, user: Uuid }),
    body: UpdateMemberRequest,
    response: Member,
    summary: 'Change role, environment scope, teams of a member',
  });

/** Remove a member */
export const orgsMembersRemove = defineEndpoint({
    ...NONE,
    id: 'orgs.members.remove', action: 'members.manage', minRole: 'admin',
    method: 'DELETE',
    path: '/api/v1/orgs/{org}/members/{user}',
    auth: USER,
    params: z.strictObject({ org: OrgRef, user: Uuid }),
    response: NoContent,
    status: 204,
    summary: 'Remove a member',
  });

/** Invite by email (link valid for 7 days) */
export const orgsInvitesCreate = defineEndpoint({ ...NONE, id: 'orgs.invites.create', action: 'members.manage', minRole: 'admin', method: 'POST', path: '/api/v1/orgs/{org}/invites', auth: USER, params: OrgParams, body: InviteRequest, response: Invite, summary: 'Invite by email (link valid for 7 days)' });

/** Pending and expired invites (not accepted, not revoked), newest first */
export const MAX_INVITES = 1000;
export const orgsInvitesList = defineEndpoint({ ...NONE, id: 'orgs.invites.list', action: 'members.manage', minRole: 'admin', method: 'GET', path: '/api/v1/orgs/{org}/invites', auth: USER, params: OrgParams, response: list(Invite, MAX_INVITES), summary: 'Pending and expired invites' });

/** Send an invite again: a new 7-day link, the old one stops working; the resender becomes its sender */
export const orgsInvitesResend = defineEndpoint({
    ...NONE,
    id: 'orgs.invites.resend', action: 'members.manage', minRole: 'admin',
    method: 'POST',
    path: '/api/v1/orgs/{org}/invites/{id}/resend',
    auth: USER,
    params: z.strictObject({ org: OrgRef, id: Uuid }),
    response: Invite,
    status: 200,
    summary: 'Send an invite again with a new link',
  });

/** Revoke an invite that is not accepted: its link stops working */
export const orgsInvitesRevoke = defineEndpoint({
    ...NONE,
    id: 'orgs.invites.revoke', action: 'members.manage', minRole: 'admin',
    method: 'DELETE',
    path: '/api/v1/orgs/{org}/invites/{id}',
    auth: USER,
    params: z.strictObject({ org: OrgRef, id: Uuid }),
    response: NoContent,
    status: 204,
    summary: 'Revoke an invite',
  });

/** Accept an invite: creates the account, or joins the signed-in one */
export const invitesAccept = defineEndpoint({
    ...NONE,
    id: 'invites.accept', storeResponse: false,
    method: 'POST',
    path: '/api/v1/invites/{token}/accept',
    auth: PUBLIC,
    params: InviteTokenParams,
    body: AcceptInviteRequest,
    response: SessionResponse,
    status: 200,
    summary: 'Accept an invite: creates the account, or joins the signed-in one',
  });

/**
 * What an invite link offers, before accepting it (web A5). Every link that cannot be used (unknown, expired, used, replaced, resent
 * or revoked) answers the same token_invalid; refused tries share the counter of `invites.accept`.
 */
export const invitesPreview = defineEndpoint({
    ...NONE,
    id: 'invites.preview',
    method: 'GET',
    path: '/api/v1/invites/{token}',
    auth: PUBLIC,
    params: InviteTokenParams,
    response: InvitePreview,
    summary: 'What an invite link offers, before accepting it',
  });

/** API tokens (without values) */
export const orgsApiTokensList = defineEndpoint({ ...NONE, id: 'orgs.apiTokens.list', action: 'tokens.manage', minRole: 'admin', method: 'GET', path: '/api/v1/orgs/{org}/api-tokens', auth: USER, params: OrgParams, response: list(ApiToken, 500), summary: 'API tokens (without values)' });

/** Create an API token; the value is shown once */
export const orgsApiTokensCreate = defineEndpoint({ ...NONE, id: 'orgs.apiTokens.create', action: 'tokens.manage', minRole: 'admin', storeResponse: false, method: 'POST', path: '/api/v1/orgs/{org}/api-tokens', auth: USER, params: OrgParams, body: CreateApiTokenRequest, response: CreatedApiToken, summary: 'Create an API token; the value is shown once' });

/** Revoke an API token */
export const orgsApiTokensRevoke = defineEndpoint({
    ...NONE,
    id: 'orgs.apiTokens.revoke', action: 'tokens.manage', minRole: 'admin',
    method: 'DELETE',
    path: '/api/v1/orgs/{org}/api-tokens/{id}',
    auth: USER,
    params: z.strictObject({ org: OrgRef, id: Uuid }),
    response: NoContent,
    status: 204,
    summary: 'Revoke an API token',
  });

/** Audit log; format=csv exports */
export const orgsAudit = defineEndpoint({
    ...NONE,
    id: 'orgs.audit', action: 'audit.view', minRole: 'admin',
    method: 'GET',
    path: '/api/v1/orgs/{org}/audit',
    auth: USER,
    params: OrgParams,
    query: AuditQuery,
    // format=csv answers with text/csv instead of the page of entries.
    response: Page(AuditEntry),
    alsoResponds: [{ status: 200, contentType: 'text/csv', schema: text(10_000_000), binary: false }],
    summary: 'Audit log; format=csv exports',
  });

/** Export all company data as a zip of JSON files */
export const orgsExport = defineEndpoint({
    ...NONE,
    id: 'orgs.export', action: 'org.export', minRole: 'owner',
    method: 'GET',
    path: '/api/v1/orgs/{org}/export',
    auth: USER,
    params: OrgParams,
    response: z.string().max(268_435_456).meta({ format: 'binary' }),
    contentType: 'application/zip',
    binary: true,
    summary: 'Export all company data as a zip of JSON files',
  });

const UsageCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** The usage cards of the company page (X2, T-150; moved here from the API in T-152). */
export const UsageResponse = z.object({
  members: UsageCount,
  /** Invites not accepted and not expired. */
  pending_invites: UsageCount,
  services: UsageCount,
  checks: UsageCount,
  environments: UsageCount,
  status_pages: UsageCount,
});

/** Usage of the company; any member without a limited scope (`view`). */
export const orgsUsage = defineEndpoint({
  ...NONE,
  id: 'orgs.usage',
  action: 'view',
  method: 'GET',
  path: '/api/v1/orgs/{org}/usage',
  auth: USER,
  params: OrgParams,
  response: UsageResponse,
  summary: 'Usage of the company: members, pending invites, services, checks, environments, status pages',
});

/** Leave the company: any member; "not the last owner" is a rule of core, the API answers with an error */
export const orgsLeave = defineEndpoint({ ...NONE, id: 'orgs.leave', action: 'org.leave', method: 'POST', path: '/api/v1/orgs/{org}/leave', auth: USER, params: OrgParams, response: NoContent, status: 204, summary: 'Leave the company (Q-39 16: any member)' });

/**
 * T-383 (BUSINESS_LOGIC 1: only the owner "передать владение"; API.md names no route, so the path is ours). `user_id`: an admin of the
 * company with every environment (core `validateOwnershipTransfer`: not the owner themselves, not limited). In ONE transaction the
 * owner becomes an admin and the admin the owner, so the company never has none or two more; both member rows are audited.
 * Refusals: 404 `not_found` on `body.user_id` (not a member), 409 `invalid_state` on `body.user_id` (self, limited, not an admin).
 *
 * T-420 (owner answer Q-135): the owner confirms with exactly ONE factor, the strongest they have:
 *   - second factor on: `code` (TOTP) or `backup_code`; `current_password` is refused with 409 `invalid_state` on `body.code`;
 *   - second factor off: `current_password`; a code is refused with 409 `invalid_state` on `body.code` / `body.backup_code`.
 * A wrong factor: 403 `invalid_credentials` on `body.current_password`, 400 `invalid_code` on `body.code` / `body.backup_code`; tries
 * are counted like sign-in (5 failures lock that factor for 15 minutes: 423 `account_locked` with Retry-After).
 * In a company that requires a second factor (`Org.mfa_required`) the new owner must have it on: 409 `mfa_required` on `body.user_id`.
 */
export const TransferOwnershipRequest = z
  .strictObject({
    user_id: Uuid,
    current_password: text(PASSWORD_MAX_LENGTH, 1).optional(),
    code: SixDigitCode.optional(),
    backup_code: BackupCode.optional(),
  })
  .check(
    z.refine((o) => [o.current_password, o.code, o.backup_code].filter((v) => v !== undefined).length === 1, {
      message: 'confirm with exactly one of current_password, code, backup_code',
      path: ['current_password'],
    }),
  );
/** Both changed members as they are after the transfer: the former owner (now admin) and the new owner. */
export const TransferOwnershipResponse = z.object({ previous_owner: Member, owner: Member });

/** Transfer the ownership of the company to one of its admins (the owner becomes an admin) */
export const orgsTransferOwnership = defineEndpoint({
  ...NONE,
  id: 'orgs.transferOwnership',
  action: 'org.transfer_ownership',
  minRole: 'owner',
  method: 'POST',
  path: '/api/v1/orgs/{org}/transfer-ownership',
  auth: USER,
  params: OrgParams,
  body: TransferOwnershipRequest,
  response: TransferOwnershipResponse,
  status: 200,
  summary: 'Transfer the ownership to an admin of the company; the owner becomes an admin',
});

export const endpoints = [orgsCreate, orgsGet, orgsUpdate, orgsMembersList, orgsMembersUpdate, orgsMembersRemove, orgsInvitesCreate, orgsInvitesList, orgsInvitesResend, orgsInvitesRevoke, invitesAccept, invitesPreview, orgsApiTokensList, orgsApiTokensCreate, orgsApiTokensRevoke, orgsAudit, orgsExport, orgsUsage, orgsLeave, orgsTransferOwnership] as const;
