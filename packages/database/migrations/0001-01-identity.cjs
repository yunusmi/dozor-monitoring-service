'use strict';
// Accounts: users, credentials, sessions and every one-time token of a person. These tables belong to a user, not to a company.
const { EMAIL, HASH, IDENTITY, NOW, TIME, USER, email, envelope, label, migration, policy, rls } = require('../config/migration.cjs');

const own = `user_id = ${USER}`;
const self = (table) => policy(table, 'self', 'ALL', own, own);
const byHash = (table) => policy(table, 'lookup_hash', 'SELECT', `token_hash = ${HASH}`);
const tokenHash = (table) =>
  `token_hash bytea NOT NULL CONSTRAINT ${table}_token_hash_key UNIQUE CONSTRAINT ${table}_token_hash_check CHECK (octet_length(token_hash) = 32)`;
const userId = (table) => `user_id uuid NOT NULL CONSTRAINT ${table}_user_fkey REFERENCES public.users (id) ON DELETE CASCADE`;

// INSERT is granted for named columns: created_at, updated_at and the times of the logs come from the database only.
module.exports = migration(__filename, {
  up: [
    `CREATE FUNCTION public.touch_updated_at() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     BEGIN
       NEW.updated_at := date_trunc('milliseconds', now());
       RETURN NEW;
     END $fn$;
     REVOKE ALL ON FUNCTION public.touch_updated_at() FROM PUBLIC;`,

    `CREATE TABLE public.users (
       id uuid CONSTRAINT users_pkey PRIMARY KEY,
       email public.citext NOT NULL CONSTRAINT users_email_key UNIQUE CONSTRAINT users_email_check CHECK (${email('email')}),
       email_verified_at ${TIME},
       name text CONSTRAINT users_name_check CHECK (${label('name', 120)}),
       locale text NOT NULL CONSTRAINT users_locale_check CHECK (locale IN ('ru', 'en')),
       timezone text NOT NULL CONSTRAINT users_timezone_check CHECK (${label('timezone', 64)}),
       created_at ${NOW},
       updated_at ${NOW}
     );
     CREATE TRIGGER users_touch BEFORE UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('users')}
     ${policy('users', 'self', 'ALL', `id = ${USER}`, `id = ${USER}`)}
     ${policy('users', 'lookup_email', 'SELECT', `email = ${EMAIL}`)}
     GRANT SELECT, INSERT (id, email, email_verified_at, name, locale, timezone),
       UPDATE (email, email_verified_at, name, locale, timezone) ON public.users TO dozor_app;`,

    // Not columns of users: a company may read the users rows of its members, and a row level policy cannot hide a column.
    `CREATE TABLE public.user_credentials (
       user_id uuid CONSTRAINT user_credentials_pkey PRIMARY KEY
         CONSTRAINT user_credentials_user_fkey REFERENCES public.users (id) ON DELETE CASCADE,
       password_hash text CONSTRAINT user_credentials_password_hash_check CHECK (password_hash ~ '^[$]argon2id[$]' AND length(password_hash) <= 512),
       password_changed_at ${TIME},
       failed_password_attempts integer NOT NULL DEFAULT 0
         CONSTRAINT user_credentials_password_attempts_check CHECK (failed_password_attempts >= 0),
       password_locked_until ${TIME},
       totp_secret_enc bytea CONSTRAINT user_credentials_totp_secret_check CHECK (${envelope('totp_secret_enc')}),
       totp_enabled_at ${TIME},
       totp_last_step bigint,
       failed_mfa_attempts integer NOT NULL DEFAULT 0 CONSTRAINT user_credentials_mfa_attempts_check CHECK (failed_mfa_attempts >= 0),
       mfa_locked_until ${TIME},
       updated_at ${NOW},
       CONSTRAINT user_credentials_totp_enabled_check CHECK (totp_enabled_at IS NULL OR totp_secret_enc IS NOT NULL)
     );
     CREATE TRIGGER user_credentials_touch BEFORE UPDATE ON public.user_credentials
       FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('user_credentials')}
     ${self('user_credentials')}
     GRANT SELECT, INSERT (user_id, password_hash, password_changed_at, failed_password_attempts, password_locked_until, totp_secret_enc,
         totp_enabled_at, totp_last_step, failed_mfa_attempts, mfa_locked_until),
       UPDATE (password_hash, password_changed_at, failed_password_attempts, password_locked_until, totp_secret_enc,
         totp_enabled_at, totp_last_step, failed_mfa_attempts, mfa_locked_until) ON public.user_credentials TO dozor_app;`,

    `CREATE TABLE public.user_identities (
       id uuid CONSTRAINT user_identities_pkey PRIMARY KEY,
       ${userId('user_identities')},
       provider text NOT NULL CONSTRAINT user_identities_provider_check CHECK (provider IN ('github', 'google')),
       subject text NOT NULL CONSTRAINT user_identities_subject_check CHECK (${label('subject', 255)}),
       created_at ${NOW},
       CONSTRAINT user_identities_provider_subject_key UNIQUE (provider, subject),
       CONSTRAINT user_identities_user_provider_key UNIQUE (user_id, provider)
     );
     ${rls('user_identities')}
     ${self('user_identities')}
     ${policy('user_identities', 'lookup_identity', 'SELECT', `provider || ':' || subject = ${IDENTITY}`)}
     GRANT SELECT, INSERT (id, user_id, provider, subject), DELETE ON public.user_identities TO dozor_app;`,

    // token_hash: the cookie of the web client or the current access token of a mobile one.
    `CREATE TABLE public.sessions (
       id uuid CONSTRAINT sessions_pkey PRIMARY KEY,
       ${userId('sessions')},
       ${tokenHash('sessions')},
       token_expires_at ${TIME} NOT NULL,
       client text CONSTRAINT sessions_client_check CHECK (client IN ('web', 'ios', 'android')),
       device text CONSTRAINT sessions_device_check CHECK (length(device) <= 200),
       ip inet,
       user_agent text CONSTRAINT sessions_user_agent_check CHECK (length(user_agent) <= 512),
       created_at ${NOW},
       last_seen_at ${NOW},
       expires_at ${TIME} NOT NULL,
       revoked_at ${TIME},
       CONSTRAINT sessions_user_id_key UNIQUE (user_id, id)
     );
     CREATE INDEX sessions_expires_idx ON public.sessions (expires_at);
     ${rls('sessions')}
     ${self('sessions')}
     ${byHash('sessions')}
     GRANT SELECT, INSERT (id, user_id, token_hash, token_expires_at, client, device, ip, user_agent, last_seen_at, expires_at, revoked_at),
       UPDATE (token_hash, token_expires_at, device, ip, user_agent, last_seen_at, expires_at, revoked_at)
       ON public.sessions TO dozor_app;`,

    `CREATE TABLE public.refresh_tokens (
       id uuid CONSTRAINT refresh_tokens_pkey PRIMARY KEY,
       user_id uuid NOT NULL,
       session_id uuid NOT NULL,
       ${tokenHash('refresh_tokens')},
       created_at ${NOW},
       expires_at ${TIME} NOT NULL,
       used_at ${TIME},
       revoked_at ${TIME},
       replaced_by uuid,
       CONSTRAINT refresh_tokens_user_id_key UNIQUE (user_id, id),
       CONSTRAINT refresh_tokens_session_fkey FOREIGN KEY (user_id, session_id) REFERENCES public.sessions (user_id, id) ON DELETE CASCADE,
       CONSTRAINT refresh_tokens_replaced_by_fkey FOREIGN KEY (user_id, replaced_by)
         REFERENCES public.refresh_tokens (user_id, id) ON DELETE SET NULL (replaced_by)
     );
     CREATE INDEX refresh_tokens_session_idx ON public.refresh_tokens (user_id, session_id);
     CREATE INDEX refresh_tokens_replaced_by_idx ON public.refresh_tokens (user_id, replaced_by);
     CREATE INDEX refresh_tokens_expires_idx ON public.refresh_tokens (expires_at);
     ${rls('refresh_tokens')}
     ${self('refresh_tokens')}
     ${byHash('refresh_tokens')}
     GRANT SELECT, INSERT (id, user_id, session_id, token_hash, expires_at, used_at, revoked_at, replaced_by),
       UPDATE (used_at, revoked_at, replaced_by) ON public.refresh_tokens TO dozor_app;`,

    // One usable code per user and purpose: parallel codes would multiply the chances of a guess.
    `CREATE TABLE public.email_codes (
       id uuid CONSTRAINT email_codes_pkey PRIMARY KEY,
       ${userId('email_codes')},
       purpose text NOT NULL CONSTRAINT email_codes_purpose_check CHECK (purpose IN ('verify-email', 'change-email', 'login')),
       email public.citext NOT NULL CONSTRAINT email_codes_email_check CHECK (${email('email')}),
       code_mac text NOT NULL
         CONSTRAINT email_codes_code_mac_check CHECK (code_mac ~ '^v1[.][a-z0-9][a-z0-9_-]{0,31}[.][A-Za-z0-9_-]{43}$'),
       attempts integer NOT NULL DEFAULT 0 CONSTRAINT email_codes_attempts_check CHECK (attempts >= 0),
       created_at ${NOW},
       expires_at ${TIME} NOT NULL,
       consumed_at ${TIME}
     );
     CREATE UNIQUE INDEX email_codes_active_key ON public.email_codes (user_id, purpose) WHERE consumed_at IS NULL;
     CREATE INDEX email_codes_expires_idx ON public.email_codes (expires_at);
     ${rls('email_codes')}
     ${self('email_codes')}
     GRANT SELECT, INSERT (id, user_id, purpose, email, code_mac, attempts, expires_at, consumed_at), UPDATE (attempts, consumed_at)
       ON public.email_codes TO dozor_app;`,

    `CREATE TABLE public.password_reset_tokens (
       id uuid CONSTRAINT password_reset_tokens_pkey PRIMARY KEY,
       ${userId('password_reset_tokens')},
       ${tokenHash('password_reset_tokens')},
       created_at ${NOW},
       expires_at ${TIME} NOT NULL,
       used_at ${TIME}
     );
     CREATE INDEX password_reset_tokens_user_idx ON public.password_reset_tokens (user_id);
     CREATE INDEX password_reset_tokens_expires_idx ON public.password_reset_tokens (expires_at);
     ${rls('password_reset_tokens')}
     ${self('password_reset_tokens')}
     ${byHash('password_reset_tokens')}
     GRANT SELECT, INSERT (id, user_id, token_hash, expires_at, used_at), UPDATE (used_at) ON public.password_reset_tokens TO dozor_app;`,

    // Short codes: the stored form must be slow (argon2id) or keyed (v1 MAC), a plain hash would be reversed.
    `CREATE TABLE public.backup_codes (
       id uuid CONSTRAINT backup_codes_pkey PRIMARY KEY,
       ${userId('backup_codes')},
       code_hash text NOT NULL CONSTRAINT backup_codes_code_hash_check
         CHECK ((code_hash ~ '^[$]argon2id[$]' OR code_hash ~ '^v1[.][a-z0-9][a-z0-9_-]{0,31}[.][A-Za-z0-9_-]{43}$') AND length(code_hash) <= 512),
       created_at ${NOW},
       used_at ${TIME}
     );
     CREATE INDEX backup_codes_user_idx ON public.backup_codes (user_id);
     ${rls('backup_codes')}
     ${self('backup_codes')}
     GRANT SELECT, INSERT (id, user_id, code_hash, used_at), UPDATE (used_at), DELETE ON public.backup_codes TO dozor_app;`,

    `CREATE TABLE public.pairing_codes (
       id uuid CONSTRAINT pairing_codes_pkey PRIMARY KEY,
       ${userId('pairing_codes')},
       ${tokenHash('pairing_codes')},
       created_at ${NOW},
       expires_at ${TIME} NOT NULL,
       used_at ${TIME}
     );
     CREATE INDEX pairing_codes_user_idx ON public.pairing_codes (user_id);
     CREATE INDEX pairing_codes_expires_idx ON public.pairing_codes (expires_at);
     ${rls('pairing_codes')}
     ${self('pairing_codes')}
     ${byHash('pairing_codes')}
     GRANT SELECT, INSERT (id, user_id, token_hash, expires_at, used_at), UPDATE (used_at) ON public.pairing_codes TO dozor_app;`,

    // Actions without a company (auth, me). Append only, the time comes from the database.
    `CREATE TABLE public.account_audit_log (
       id uuid CONSTRAINT account_audit_log_pkey PRIMARY KEY,
       ${userId('account_audit_log')},
       action text NOT NULL CONSTRAINT account_audit_log_action_check CHECK (${label('action', 100)}),
       object_type text NOT NULL CONSTRAINT account_audit_log_object_type_check CHECK (${label('object_type', 100)}),
       object_id text CONSTRAINT account_audit_log_object_id_check CHECK (length(object_id) <= 200),
       diff jsonb CONSTRAINT account_audit_log_diff_check CHECK (jsonb_typeof(diff) = 'object' AND pg_column_size(diff) <= 1048576),
       source text NOT NULL CONSTRAINT account_audit_log_source_check CHECK (source IN ('web', 'ios', 'android', 'api')),
       at ${NOW}
     );
     CREATE INDEX account_audit_log_user_at_idx ON public.account_audit_log (user_id, at DESC, id DESC);
     ${rls('account_audit_log')}
     ${policy('account_audit_log', 'self_read', 'SELECT', own)}
     ${policy('account_audit_log', 'self_append', 'INSERT', null, own)}
     GRANT SELECT, INSERT (id, user_id, action, object_type, object_id, diff, source) ON public.account_audit_log TO dozor_app;`,
  ],
  down: [
    `DROP TABLE public.account_audit_log, public.pairing_codes, public.backup_codes, public.password_reset_tokens, public.email_codes,
       public.refresh_tokens, public.sessions, public.user_identities, public.user_credentials, public.users;
     DROP FUNCTION public.touch_updated_at();`,
  ],
});
