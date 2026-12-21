// Closed lists of the CHECK constraints. An integration test compares them with the catalog, a unit test with @dozor/contracts.
import { OAUTH_PROVIDERS } from '../../client/providers.ts';

export { OAUTH_PROVIDERS };
export const LOCALES = ['ru', 'en'] as const;
export const REGIONS = ['ru', 'eu'] as const;
export const ROLES = ['owner', 'admin', 'engineer', 'viewer'] as const;
export const INVITE_ROLES = ['admin', 'engineer', 'viewer'] as const;
export const SCOPE_KINDS = ['all', 'list'] as const;
export const SESSION_CLIENTS = ['web', 'ios', 'android'] as const;
export const EMAIL_CODE_PURPOSES = ['verify-email', 'change-email', 'login'] as const;
/** Q-62 answer 5 (T-152, migration 0003-99): telegram, push and system (a job of the worker) next to the clients and the API. */
export const AUDIT_SOURCES = ['web', 'ios', 'android', 'api', 'telegram', 'push', 'system'] as const;
export const AUDIT_ACTOR_TYPES = ['user', 'token', 'system'] as const;
export const IDEMPOTENCY_ACTORS = ['user', 'token'] as const;
export const API_TOKEN_SCOPES = [
  'checks:write',
  'deploys:write',
  'heartbeat:write',
  'incidents:read',
  'incidents:write',
  'metrics:read',
  'services:write',
] as const;
export const AGENT_STATUSES = ['online', 'offline'] as const;
export const DOMAIN_METHODS = ['dns', 'file'] as const;
export const SERVICE_TYPES = ['http', 'postgres', 'redis', 'rabbitmq', 'kafka', 'server', 'cron', 'k8s'] as const;
export const MANAGED_BY = ['terraform'] as const;
export const ADDRESS_VIA = ['cloud', 'agent'] as const;
export const DEP_SOURCES = ['manual', 'traffic'] as const;
export const CHECK_KINDS = ['http', 'ssl', 'dns', 'tcp', 'postgres', 'redis', 'rabbitmq', 'kafka', 'k8s', 'node', 'heartbeat'] as const;
export const SEVERITIES = ['warning', 'critical'] as const;
export const SECRET_TYPES = ['password', 'login', 'token', 'ca_cert'] as const;
export const CLOUD_LOCATIONS = ['fra', 'hel', 'msk'] as const;

/** Which column takes its values from which list: `table.column`. */
export const COLUMN_VALUES: Readonly<Record<string, readonly string[]>> = {
  'users.locale': LOCALES,
  'user_identities.provider': OAUTH_PROVIDERS,
  'sessions.client': SESSION_CLIENTS,
  'email_codes.purpose': EMAIL_CODE_PURPOSES,
  'account_audit_log.source': AUDIT_SOURCES,
  'orgs.region': REGIONS,
  'memberships.role': ROLES,
  'memberships.scope_kind': SCOPE_KINDS,
  'invites.role': INVITE_ROLES,
  'invites.scope_kind': SCOPE_KINDS,
  'api_tokens.scope_kind': SCOPE_KINDS,
  'api_tokens.scopes': API_TOKEN_SCOPES,
  'agents.status': AGENT_STATUSES,
  'audit_log.actor_type': AUDIT_ACTOR_TYPES,
  'audit_log.source': AUDIT_SOURCES,
  'domain_verifications.method': DOMAIN_METHODS,
  'services.type': SERVICE_TYPES,
  'services.managed_by': MANAGED_BY,
  'service_envs.address_via': ADDRESS_VIA,
  'service_deps.source': DEP_SOURCES,
  'checks.kind': CHECK_KINDS,
  'checks.severity': SEVERITIES,
  // 0004-13 (T-353): why the cloud runs of a check are paused
  'checks.cloud_paused_reason': ['domain_revoked'],
  'secrets.type': SECRET_TYPES,
  'idempotency_keys.actor_type': IDEMPOTENCY_ACTORS,
};

/** NOT NULL columns the database fills (`now()`): no default in the model, so that the column is not part of the INSERT. */
export const FILLED_BY_DATABASE: readonly string[] = ['created_at', 'updated_at', 'last_seen_at', 'at'];
