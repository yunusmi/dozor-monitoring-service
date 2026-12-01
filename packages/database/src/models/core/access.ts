// The declared rights of the core tables. The integration test compares them with pg_catalog: a difference in either direction is red.
import type { AreaAccess, Grants, PolicyAccess, TableAccess } from '../../client/catalog.ts';

const ORG = 'app.org_id';
const USER = 'app.user_id';
const HASH = 'app.lookup_hash';
const all = (...settings: string[]): PolicyAccess => ({ command: 'ALL', settings });
const read = (...settings: string[]): PolicyAccess => ({ command: 'SELECT', settings });
const insert = (...settings: string[]): PolicyAccess => ({ command: 'INSERT', settings });
const byHash = read(HASH);

const account = (app: Grants, extra: TableAccess['policies'] = {}): TableAccess => ({ policies: { self: all(USER), ...extra }, app, system: {} });
const tenant = (app: Grants, system: Grants = {}, extra: TableAccess['policies'] = {}): TableAccess => ({
  policies: { tenant: all(ORG), ...extra },
  app,
  system,
});

export const access: AreaAccess = {
  tables: {
    // ---- accounts ----
    users: account(
      { select: 'all', insert: 'all', update: ['email', 'email_verified_at', 'name', 'locale', 'timezone'] },
      { lookup_email: read('app.lookup_email'), member_read: read(ORG) },
    ),
    user_credentials: account({
      select: 'all',
      insert: 'all',
      update: [
        'password_hash',
        'password_changed_at',
        'failed_password_attempts',
        'password_locked_until',
        'totp_secret_enc',
        'totp_enabled_at',
        'totp_last_step',
        'failed_mfa_attempts',
        'mfa_locked_until',
      ],
    }),
    user_identities: account({ select: 'all', insert: 'all', delete: true }, { lookup_identity: read('app.lookup_identity') }),
    sessions: account(
      {
        select: 'all',
        insert: 'all',
        update: ['token_hash', 'token_expires_at', 'device', 'ip', 'user_agent', 'last_seen_at', 'expires_at', 'revoked_at'],
      },
      { lookup_hash: byHash },
    ),
    refresh_tokens: account({ select: 'all', insert: 'all', update: ['used_at', 'revoked_at', 'replaced_by'] }, { lookup_hash: byHash }),
    email_codes: account({ select: 'all', insert: 'all', update: ['attempts', 'consumed_at'] }),
    password_reset_tokens: account({ select: 'all', insert: 'all', update: ['used_at'] }, { lookup_hash: byHash }),
    backup_codes: account({ select: 'all', insert: 'all', update: ['used_at'], delete: true }),
    pairing_codes: account({ select: 'all', insert: 'all', update: ['used_at'] }, { lookup_hash: byHash }),
    account_audit_log: {
      policies: { self_read: read(USER), self_append: insert(USER) },
      app: { select: 'all', insert: ['id', 'user_id', 'action', 'object_type', 'object_id', 'diff', 'source'] },
      system: {},
    },
    // ---- companies ----
    orgs: tenant(
      { select: 'all', insert: 'all', update: ['name', 'timezone', 'ai_enabled', 'deletion_requested_at'] },
      { select: ['id'] },
      { own_read: read(ORG, USER) },
    ),
    org_settings: tenant(
      { select: 'all', insert: 'all', update: ['mfa_required', 'sign_in_only', 'raw_retention_days', 'aggregate_retention_days'] },
      { select: ['org_id', 'raw_retention_days', 'aggregate_retention_days'] },
    ),
    environments: tenant({ select: 'all', insert: 'all', update: ['name', 'oncall_enabled'], delete: true }, { select: ['org_id', 'id'] }),
    memberships: {
      policies: {
        tenant_read: read(ORG),
        tenant_update: { command: 'UPDATE', settings: [ORG] },
        tenant_delete: { command: 'DELETE', settings: [ORG] },
        tenant_join: insert(ORG, USER),
        own_read: read(ORG, USER),
      },
      app: { select: 'all', insert: 'all', update: ['role', 'scope_kind', 'env_scope', 'teams'], delete: true },
      system: {},
    },
    invites: tenant({ select: 'all', insert: 'all', update: ['token_hash', 'expires_at', 'accepted_at'], delete: true }, {}, { lookup_hash: byHash }),
    api_tokens: tenant({ select: 'all', insert: 'all', update: ['name', 'last_used_at'], delete: true }, {}, { lookup_hash: byHash }),
    agents: tenant(
      {
        select: 'all',
        insert: 'all',
        update: ['name', 'token_hash', 'version', 'env_ids', 'last_seen_at', 'ip', 'status'],
        delete: true,
      },
      { select: ['org_id', 'id', 'status', 'last_seen_at'], update: ['status'] },
      { lookup_hash: byHash },
    ),
    audit_log: {
      policies: { tenant_read: read(ORG), tenant_append: insert(ORG) },
      app: {
        select: 'all',
        insert: ['org_id', 'id', 'actor_type', 'actor_id', 'action', 'object_type', 'object_id', 'env_id', 'diff', 'source'],
      },
      system: {},
    },
    domain_verifications: tenant({ select: 'all', insert: 'all', update: ['verified_at', 'last_checked_at'], delete: true }),
    // ---- services ----
    services: tenant(
      { select: 'all', insert: 'all', update: ['name', 'owner_team', 'managed_by'], delete: true },
      { select: ['org_id', 'id', 'type'] },
    ),
    service_envs: tenant({ select: 'all', insert: 'all', update: ['base_url', 'address_via', 'enabled'], delete: true }, { select: 'all' }),
    service_deps: tenant({ select: 'all', insert: 'all', update: ['source', 'confirmed_at'], delete: true }),
    checks: tenant(
      {
        select: 'all',
        insert: 'all',
        update: [
          'service_id',
          'config',
          'interval_s',
          'timeout_ms',
          'severity',
          'run_from',
          'env_ids',
          'flap_n',
          'flap_m',
          'min_locations',
          'heartbeat_token_hash',
          'heartbeat_token_enc',
        ],
        delete: true,
      },
      { select: ['org_id', 'id', 'service_id', 'kind', 'interval_s', 'timeout_ms', 'run_from', 'env_ids', 'updated_at'] },
      { lookup_hash: byHash },
    ),
    secrets: tenant({ select: 'all', insert: 'all', update: ['name', 'type', 'used_by'], delete: true }),
    secret_values: tenant({ select: 'all', insert: 'all', update: ['value_enc'], delete: true }),
  },
  withoutRls: {
    SequelizeMeta: 'names of the applied migrations, written by sequelize-cli as dozor_owner; nobody else has a right on it',
  },
  functions: [
    'public.check_check_refs()',
    'public.check_env_refs()',
    'public.check_secret_refs()',
    'public.check_service_env_address()',
    'public.touch_updated_at()',
  ],
};
