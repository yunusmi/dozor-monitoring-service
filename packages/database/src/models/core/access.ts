// The declared rights of the core tables. The integration test compares them with pg_catalog: a difference in either direction is red.
// INSERT names its columns, so that the times the database fills cannot be written by the application.
import type { AreaAccess, Columns, Grants, PolicyAccess, TableAccess } from '../../client/area.ts';

const ORG = 'app.org_id';
const USER = 'app.user_id';
const HASH = 'app.lookup_hash';
const all = (...settings: string[]): PolicyAccess => ({ command: 'ALL', settings });
const read = (...settings: string[]): PolicyAccess => ({ command: 'SELECT', settings });
const insert = (...settings: string[]): PolicyAccess => ({ command: 'INSERT', settings });
const byHash = read(HASH);

const account = (app: Grants, extra: TableAccess['policies'] = {}): TableAccess => ({ policies: { self: all(USER), ...extra }, app, system: {} });
/**
 * T-329 (migration 0004-19): the janitor of the worker deletes ended rows across accounts (Q-62: 90 days after they ended). It reads the key
 * and the columns that say when the row ended, nothing else; trigger <table>_delete_ended_only refuses dozor_system a live row.
 */
const ended = (columns: readonly string[]): Grants => ({ select: ['id', 'expires_at', ...columns], delete: true });
const tenant = (app: Grants, system: Grants = {}, extra: TableAccess['policies'] = {}): TableAccess => ({
  policies: { tenant: all(ORG), ...extra },
  app,
  system,
});
/** SELECT of the whole table, INSERT and UPDATE of the named columns. */
const siu = (inserted: Columns, updated: readonly string[]): Grants => ({ select: 'all', insert: inserted, update: updated });
const siud = (inserted: Columns, updated: readonly string[]): Grants => ({ ...siu(inserted, updated), delete: true });

const credentials = [
  'password_hash',
  'password_changed_at',
  'failed_password_attempts',
  'password_locked_until',
  'totp_secret_enc',
  'totp_enabled_at',
  'totp_last_step',
  'failed_mfa_attempts',
  'mfa_locked_until',
];
const checkColumns = [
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
];
const keyColumns = ['key_hash', 'endpoint', 'request_hash', 'response_status', 'response_body', 'completed_at', 'expires_at'];
const answer = ['response_status', 'response_body', 'completed_at'];

export const access: AreaAccess = {
  tables: {
    // ---- accounts ----
    users: {
      ...account(
        siu(['id', 'email', 'email_verified_at', 'name', 'locale', 'timezone'], ['email', 'email_verified_at', 'name', 'locale', 'timezone']),
        { lookup_email: read('app.lookup_email'), member_read: read(ORG) },
      ),
      key: 'id',
    },
    user_credentials: account(siu(['user_id', ...credentials], credentials)),
    user_identities: account(
      { select: 'all', insert: ['id', 'user_id', 'provider', 'subject'], delete: true },
      { lookup_identity: read('app.lookup_identity') },
    ),
    sessions: {
      ...account(
        siu(
          ['id', 'user_id', 'token_hash', 'token_expires_at', 'client', 'device', 'ip', 'user_agent', 'last_seen_at', 'expires_at', 'revoked_at'],
          ['token_hash', 'token_expires_at', 'device', 'ip', 'user_agent', 'last_seen_at', 'expires_at', 'revoked_at'],
        ),
        { lookup_hash: byHash },
      ),
      system: ended(['revoked_at']),
    },
    refresh_tokens: {
      ...account(
        siu(['id', 'user_id', 'session_id', 'token_hash', 'expires_at', 'used_at', 'revoked_at', 'replaced_by'], ['used_at', 'revoked_at', 'replaced_by']),
        { lookup_hash: byHash },
      ),
      // a used (rotated) token is not ended: its reuse ends the session (T-329 security review), so it stays until expiry or revocation
      system: ended(['revoked_at']),
    },
    email_codes: {
      ...account(siu(['id', 'user_id', 'purpose', 'email', 'code_mac', 'attempts', 'expires_at', 'consumed_at'], ['attempts', 'consumed_at'])),
      system: ended(['consumed_at']),
    },
    password_reset_tokens: {
      ...account(siu(['id', 'user_id', 'token_hash', 'expires_at', 'used_at'], ['used_at']), { lookup_hash: byHash }),
      system: ended(['used_at']),
    },
    backup_codes: account(siud(['id', 'user_id', 'code_hash', 'used_at'], ['used_at'])),
    pairing_codes: {
      ...account(siu(['id', 'user_id', 'token_hash', 'expires_at', 'used_at'], ['used_at']), { lookup_hash: byHash }),
      system: ended(['used_at']),
    },
    account_audit_log: {
      policies: { self_read: read(USER), self_append: insert(USER) },
      app: { select: 'all', insert: ['id', 'user_id', 'action', 'object_type', 'object_id', 'diff', 'source'] },
      system: {},
    },
    // T-358 (migration 0004-06): the janitor of the worker deletes expired keys across accounts; trigger <table>_delete_expired_only refuses
    // dozor_system a key that has not expired.
    account_idempotency_keys: {
      ...account(siud(['user_id', ...keyColumns], answer)),
      system: { select: ['user_id', 'key_hash', 'expires_at'], delete: true },
    },
    // ---- companies ----
    orgs: {
      ...tenant(
        siu(
          ['id', 'name', 'slug', 'region', 'timezone', 'ai_enabled', 'deletion_requested_at'],
          ['name', 'timezone', 'ai_enabled', 'deletion_requested_at'],
        ),
        { select: ['id'] },
        { own_read: read(ORG, USER) },
      ),
      key: 'id',
    },
    org_settings: tenant(
      siu(
        ['org_id', 'mfa_required', 'raw_retention_days', 'aggregate_retention_days'],
        ['mfa_required', 'raw_retention_days', 'aggregate_retention_days'],
      ),
      { select: ['org_id', 'raw_retention_days', 'aggregate_retention_days'] },
    ),
    // archived_at (Q-65, migration 0002-06): set and cleared by the app, read by the scheduler and the janitor.
    // own_read (migration 0004-14, T-374): the account scope reads the environments of its memberships (GET /me/orgs); declared in T-416,
    // where the catalog test found it missing.
    environments: tenant(
      siud(['org_id', 'id', 'name', 'key', 'oncall_enabled', 'copied_from'], ['name', 'oncall_enabled', 'archived_at']),
      { select: ['org_id', 'id', 'archived_at'] },
      { own_read: read(ORG, USER) },
    ),
    memberships: {
      policies: {
        tenant_read: read(ORG),
        tenant_update: { command: 'UPDATE', settings: [ORG] },
        tenant_delete: { command: 'DELETE', settings: [ORG] },
        tenant_join: insert(ORG, USER),
        own_read: read(ORG, USER),
      },
      app: siud(['org_id', 'user_id', 'role', 'scope_kind', 'env_scope', 'teams'], ['role', 'scope_kind', 'env_scope', 'teams']),
      system: {},
    },
    // T-416 (migration 0004-17): the personal switches of a member in one company; written by the API only, read by the notifier too.
    // No DELETE: a row goes only with its membership (the cascade of the foreign key).
    user_notification_settings: tenant(siu(['org_id', 'user_id', 'notify_recovery'], ['notify_recovery'])),
    invites: tenant(
      siud(
        // teams (migration 0004-11, T-249): written once with the invite, no UPDATE.
        ['org_id', 'id', 'email', 'role', 'scope_kind', 'env_scope', 'invited_by', 'token_hash', 'expires_at', 'accepted_at', 'teams'],
        // env_scope (migration 0003-95, T-177): only the janitor of the worker writes it, to strip environments archived > 30 days ago.
        ['token_hash', 'expires_at', 'accepted_at', 'env_scope'],
      ),
      {},
      { lookup_hash: byHash },
    ),
    api_tokens: tenant(
      siud(
        ['org_id', 'id', 'name', 'token_hash', 'mask', 'scopes', 'scope_kind', 'env_scope', 'created_by', 'expires_at', 'last_used_at'],
        // env_scope (migration 0003-95, T-177): as for invites, the janitor only.
        ['name', 'last_used_at', 'env_scope'],
      ),
      {},
      { lookup_hash: byHash },
    ),
    agents: tenant(
      siud(
        ['org_id', 'id', 'name', 'token_hash', 'version', 'env_ids', 'last_seen_at', 'ip', 'status'],
        // discovered_at, discovery_connected_at (migration 0003-96, T-252): the gateway, with the agent's list of discovered services.
        ['name', 'token_hash', 'version', 'env_ids', 'last_seen_at', 'ip', 'status', 'discovered_at', 'discovery_connected_at'],
      ),
      { select: ['org_id', 'id', 'status', 'last_seen_at'], update: ['status'] },
      { lookup_hash: byHash },
    ),
    audit_log: {
      policies: { tenant_read: read(ORG), tenant_append: insert(ORG) },
      app: {
        select: 'all',
        insert: ['org_id', 'id', 'actor_type', 'actor_id', 'action', 'object_type', 'object_id', 'env_id', 'diff', 'source'],
      },
      // T-329 (migration 0004-19): the janitor deletes entries older than 365 days (Q-62), one company at a time. It reads what its WHERE
      // needs, never the actor, the diff or the environment; trigger audit_log_delete_expired_only refuses dozor_system a younger entry
      // and the newest agents.trafficDep entry of a pair.
      system: { select: ['org_id', 'id', 'action', 'object_type', 'object_id', 'at'], delete: true },
    },
    domain_verifications: tenant(
      siud(['org_id', 'id', 'domain', 'method', 'challenge', 'verified_at', 'last_checked_at'], ['verified_at', 'last_checked_at']),
    ),
    // T-358 (migration 0004-06): as account_idempotency_keys, across companies.
    idempotency_keys: tenant(siud(['org_id', 'actor_type', 'actor_id', ...keyColumns], answer), {
      select: ['org_id', 'actor_type', 'actor_id', 'key_hash', 'expires_at'],
      delete: true,
    }),
    // ---- services ----
    services: tenant(siud(['org_id', 'id', 'name', 'type', 'owner_team', 'managed_by'], ['name', 'owner_team', 'managed_by']), {
      select: ['org_id', 'id', 'type'],
    }),
    service_envs: tenant(siud('all', ['base_url', 'address_via', 'enabled']), { select: 'all' }),
    service_deps: tenant(siud(['org_id', 'service_id', 'depends_on_id', 'source', 'confirmed_at'], ['source', 'confirmed_at'])),
    // T-353 (0004-13): the pause of the cloud runs, written by the API and the worker's sweep (never inserted: a new check runs); the
    // scheduler reads the reason.
    checks: tenant(
      siud(['org_id', 'id', 'kind', ...checkColumns], [...checkColumns, 'cloud_paused_reason', 'cloud_paused_at']),
      { select: ['org_id', 'id', 'service_id', 'kind', 'interval_s', 'timeout_ms', 'run_from', 'env_ids', 'updated_at', 'cloud_paused_reason'] },
      { lookup_hash: byHash },
    ),
    secrets: tenant(siud(['org_id', 'id', 'name', 'type', 'used_by'], ['name', 'type', 'used_by'])),
    // not_after (T-169, migration 0003-03): written with the value, and once by a list for a CA value saved before the column.
    secret_values: tenant(siud(['org_id', 'id', 'secret_id', 'env_id', 'value_enc', 'not_after'], ['value_enc', 'not_after'])),
  },
  withoutRls: {
    SequelizeMeta: 'names of the applied migrations, written by sequelize-cli as dozor_owner; nobody else has a right on it',
    migration_marks: 'names of the applied migrations, written by the frame in the transaction of each; nobody else has a right on it',
  },
  globalUnique: {
    agents_token_hash_key: 'hash of a random 256-bit token',
    api_tokens_token_hash_key: 'hash of a random 256-bit token',
    checks_heartbeat_token_hash_key: 'hash of a random 256-bit token',
    invites_token_hash_key: 'hash of a random 256-bit token',
    orgs_pkey: 'the company itself',
    orgs_slug_key: 'public address of the company',
  },
  functions: [
    'public.audit_log_delete_expired_only()',
    'public.check_check_refs()',
    'public.check_env_refs()',
    'public.check_secret_refs()',
    'public.check_service_env_address()',
    'public.idempotency_delete_expired_only()',
    'public.token_delete_ended_only()',
    'public.touch_updated_at()',
  ],
};
