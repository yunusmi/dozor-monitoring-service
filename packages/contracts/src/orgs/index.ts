import { z } from 'zod';
import {
  API_TOKEN_SCOPES,
  ApiTokenScope,
  AuditSource,
  Email,
  EnvKey,
  EnvScope,
  IanaTimeZone,
  JsonPayload,
  NONE,
  Name,
  NewPassword,
  NoContent,
  OrgRef,
  Page,
  pageQueryShape,
  Region,
  Role,
  SessionResponse,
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
});

export const MAX_ENVIRONMENTS_AT_CREATE = 20;
export const OrgEnvironmentInput = z.strictObject({ name: Name, key: EnvKey });
/** `POST /orgs`: the region is chosen once and cannot be changed afterwards (it is absent from the update body). */
export const CreateOrgRequest = z.strictObject({
  name: Name,
  region: Region,
  timezone: IanaTimeZone,
  environments: z.array(OrgEnvironmentInput).min(1).max(MAX_ENVIRONMENTS_AT_CREATE),
});
export const UpdateOrgRequest = z.strictObject({
  name: Name.optional(),
  timezone: IanaTimeZone.optional(),
  ai_enabled: z.boolean().optional(),
});

export const OrgParams = z.strictObject({ org: OrgRef });

export const Member = z.object({
  user_id: Uuid,
  email: Email,
  name: text(120).nullable(),
  role: Role,
  env_scope: EnvScope,
  teams: list(text(80), 20),
});
export const UpdateMemberRequest = z.strictObject({
  role: Role.optional(),
  env_scope: EnvScope.optional(),
  teams: z.array(text(80, 1)).max(20).optional(),
});

export const InviteRequest = z.strictObject({ email: Email, role: Role, env_scope: EnvScope.optional() });
export const Invite = z.object({
  id: Uuid,
  email: Email,
  role: Role,
  env_scope: EnvScope,
  expires_at: Timestamp,
  accepted_at: Timestamp.nullable(),
});
export const AcceptInviteRequest = z.strictObject({ name: Name, password: NewPassword });

export const ApiToken = z.object({
  id: Uuid,
  name: Name,
  scopes: list(ApiTokenScope, API_TOKEN_SCOPES.length),
  env_scope: EnvScope,
  expires_at: Timestamp.nullable(),
  last_used_at: Timestamp.nullable(),
  created_by: Uuid,
  /** First characters of the token so that it can be recognised in the list. The token itself is never shown again. */
  prefix: text(16),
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

export const endpoints = [
  defineEndpoint({ ...NONE, id: 'orgs.create', method: 'POST', path: '/api/v1/orgs', auth: USER, body: CreateOrgRequest, response: Org, summary: 'Create a company' }),
  defineEndpoint({ ...NONE, id: 'orgs.get', method: 'GET', path: '/api/v1/orgs/{org}', auth: USER, params: OrgParams, response: Org, summary: 'Company' }),
  defineEndpoint({ ...NONE, id: 'orgs.update', method: 'PATCH', path: '/api/v1/orgs/{org}', auth: USER, params: OrgParams, body: UpdateOrgRequest, response: Org, summary: 'Change company settings' }),
  defineEndpoint({ ...NONE, id: 'orgs.members.list', method: 'GET', path: '/api/v1/orgs/{org}/members', auth: USER, params: OrgParams, response: list(Member, 1000), summary: 'Members' }),
  defineEndpoint({
    ...NONE,
    id: 'orgs.members.update',
    method: 'PATCH',
    path: '/api/v1/orgs/{org}/members/{user}',
    auth: USER,
    params: z.strictObject({ org: OrgRef, user: Uuid }),
    body: UpdateMemberRequest,
    response: Member,
    summary: 'Change role, environment scope, teams of a member',
  }),
  defineEndpoint({
    ...NONE,
    id: 'orgs.members.remove',
    method: 'DELETE',
    path: '/api/v1/orgs/{org}/members/{user}',
    auth: USER,
    params: z.strictObject({ org: OrgRef, user: Uuid }),
    response: NoContent,
    status: 204,
    summary: 'Remove a member',
  }),
  defineEndpoint({ ...NONE, id: 'orgs.invites.create', method: 'POST', path: '/api/v1/orgs/{org}/invites', auth: USER, params: OrgParams, body: InviteRequest, response: Invite, summary: 'Invite by email (link valid for 7 days)' }),
  defineEndpoint({
    ...NONE,
    id: 'invites.accept',
    method: 'POST',
    path: '/api/v1/invites/{token}/accept',
    auth: PUBLIC,
    params: z.strictObject({ token: text(512, 1) }),
    body: AcceptInviteRequest,
    response: SessionResponse,
    status: 200,
    summary: 'Accept an invite: creates the account',
  }),
  defineEndpoint({ ...NONE, id: 'orgs.apiTokens.list', method: 'GET', path: '/api/v1/orgs/{org}/api-tokens', auth: USER, params: OrgParams, response: list(ApiToken, 500), summary: 'API tokens (without values)' }),
  defineEndpoint({ ...NONE, id: 'orgs.apiTokens.create', method: 'POST', path: '/api/v1/orgs/{org}/api-tokens', auth: USER, params: OrgParams, body: CreateApiTokenRequest, response: CreatedApiToken, summary: 'Create an API token; the value is shown once' }),
  defineEndpoint({
    ...NONE,
    id: 'orgs.apiTokens.revoke',
    method: 'DELETE',
    path: '/api/v1/orgs/{org}/api-tokens/{id}',
    auth: USER,
    params: z.strictObject({ org: OrgRef, id: Uuid }),
    response: NoContent,
    status: 204,
    summary: 'Revoke an API token',
  }),
  defineEndpoint({
    ...NONE,
    id: 'orgs.audit',
    method: 'GET',
    path: '/api/v1/orgs/{org}/audit',
    auth: USER,
    params: OrgParams,
    query: AuditQuery,
    // format=csv answers with text/csv (a string body), otherwise a page of entries.
    response: z.union([Page(AuditEntry), text(10_000_000)]),
    summary: 'Audit log; format=csv exports',
  }),
  defineEndpoint({
    ...NONE,
    id: 'orgs.export',
    method: 'GET',
    path: '/api/v1/orgs/{org}/export',
    auth: USER,
    params: OrgParams,
    response: text(268_435_456),
    contentType: 'application/zip',
    summary: 'Export all company data as a zip of JSON files',
  }),
] as const;
