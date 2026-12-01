'use strict';
// Companies and access: companies, settings, environments, members, invites, API tokens, agents, audit log, confirmed domains.
const {
  HASH,
  NOW,
  ORG,
  TIME,
  USER,
  byOrg,
  email,
  idList,
  label,
  migration,
  notUuid,
  policy,
  rls,
  tenantPolicy,
} = require('../config/migration.cjs');

const ROLES = "('owner', 'admin', 'engineer', 'viewer')";
const API_SCOPES = ['checks:write', 'deploys:write', 'heartbeat:write', 'incidents:read', 'incidents:write', 'metrics:read', 'services:write'];
const scopeList = `scopes <@ ARRAY[${API_SCOPES.map((scope) => `'${scope}'`).join(', ')}]`;
const scopesOnce = API_SCOPES.map((scope) => `cardinality(array_positions(scopes, '${scope}')) <= 1`).join(' AND ');
// Every team has 1 to 80 characters and is not blank.
const TEAMS = `'$[*] ? (!(@ like_regex "^.{1,80}$" flag "s") || !(@ like_regex "[^[:space:]]" flag "s"))'`;
// U+200D and U+FE0F: the only invisible characters core/config accepts in a name (inside an emoji).
const ZERO_WIDTH = "chr(8205) || chr(65039)";
const orgId = (table) => `org_id uuid NOT NULL CONSTRAINT ${table}_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE`;
const pkey = (table) => `CONSTRAINT ${table}_pkey PRIMARY KEY (org_id, id)`;
const tokenHash = (table) =>
  `token_hash bytea NOT NULL CONSTRAINT ${table}_token_hash_key UNIQUE CONSTRAINT ${table}_token_hash_check CHECK (octet_length(token_hash) = 32)`;
const byHash = (table) => policy(table, 'lookup_hash', 'SELECT', `token_hash = ${HASH}`);
// NULL never means "everything": the marker says so, both columns are NOT NULL without a default, and 'all' has no list.
const envScope = (table) =>
  `scope_kind text NOT NULL CONSTRAINT ${table}_scope_kind_check CHECK (scope_kind IN ('all', 'list')),
       env_scope uuid[] NOT NULL CONSTRAINT ${table}_env_scope_check CHECK (${idList('env_scope', 100)}),
       CONSTRAINT ${table}_scope_check CHECK (scope_kind = 'list' OR cardinality(env_scope) = 0)`;
const envIdsTrigger = (table, column) =>
  `CREATE TRIGGER ${table}_env_refs BEFORE INSERT OR UPDATE OF ${column}, org_id ON public.${table}
     FOR EACH ROW EXECUTE FUNCTION public.check_env_refs('${column}');`;

module.exports = migration(__filename, {
  up: [
    // {org} in a path is an id or a slug: a slug must not look like the id of another company.
    `CREATE TABLE public.orgs (
       id uuid CONSTRAINT orgs_pkey PRIMARY KEY,
       name text NOT NULL CONSTRAINT orgs_name_check CHECK (${label('name', 120)}),
       slug text NOT NULL CONSTRAINT orgs_slug_key UNIQUE
         CONSTRAINT orgs_slug_check CHECK (length(slug) BETWEEN 3 AND 40 AND slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND ${notUuid('slug')}),
       region text NOT NULL CONSTRAINT orgs_region_check CHECK (region IN ('ru', 'eu')),
       timezone text NOT NULL CONSTRAINT orgs_timezone_check CHECK (${label('timezone', 64)}),
       ai_enabled boolean NOT NULL DEFAULT true,
       deletion_requested_at ${TIME},
       created_at ${NOW},
       updated_at ${NOW}
     );
     CREATE TRIGGER orgs_touch BEFORE UPDATE ON public.orgs FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('orgs')}
     ${policy('orgs', 'tenant', 'ALL', `id = ${ORG}`, `id = ${ORG}`)}
     GRANT SELECT, INSERT (id, name, slug, region, timezone, ai_enabled, deletion_requested_at),
       UPDATE (name, timezone, ai_enabled, deletion_requested_at) ON public.orgs TO dozor_app;
     GRANT SELECT (id) ON public.orgs TO dozor_system;`,

    // sign_in_only (Q-14) and the bounds of the retention (Q-62) are open: no grant to write the first, only a lower bound of the second.
    `CREATE TABLE public.org_settings (
       org_id uuid CONSTRAINT org_settings_pkey PRIMARY KEY
         CONSTRAINT org_settings_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE,
       mfa_required boolean NOT NULL DEFAULT false,
       sign_in_only text CONSTRAINT org_settings_sign_in_only_check CHECK (${label('sign_in_only', 100)}),
       raw_retention_days integer NOT NULL DEFAULT 30 CONSTRAINT org_settings_raw_retention_check CHECK (raw_retention_days >= 1),
       aggregate_retention_days integer NOT NULL DEFAULT 400
         CONSTRAINT org_settings_aggregate_retention_check CHECK (aggregate_retention_days >= 1),
       updated_at ${NOW}
     );
     CREATE TRIGGER org_settings_touch BEFORE UPDATE ON public.org_settings FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('org_settings')}
     ${tenantPolicy('org_settings')}
     GRANT SELECT, INSERT (org_id, mfa_required, raw_retention_days, aggregate_retention_days),
       UPDATE (mfa_required, raw_retention_days, aggregate_retention_days) ON public.org_settings TO dozor_app;
     GRANT SELECT (org_id, raw_retention_days, aggregate_retention_days) ON public.org_settings TO dozor_system;`,

    // The name is compared as core/config does with the names it accepts: without the joiners of an emoji, NFC, surrounding spaces
    // removed, case ignored.
    `CREATE TABLE public.environments (
       ${orgId('environments')},
       id uuid NOT NULL,
       name text NOT NULL CONSTRAINT environments_name_check CHECK (${label('name', 120)}),
       key text NOT NULL
         CONSTRAINT environments_key_check CHECK (length(key) BETWEEN 1 AND 40 AND key ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND ${notUuid('key')}),
       oncall_enabled boolean NOT NULL,
       copied_from uuid,
       created_at ${NOW},
       ${pkey('environments')},
       CONSTRAINT environments_key_key UNIQUE (org_id, key),
       CONSTRAINT environments_copied_from_fkey FOREIGN KEY (org_id, copied_from)
         REFERENCES public.environments (org_id, id) ON DELETE SET NULL (copied_from)
     );
     CREATE UNIQUE INDEX environments_name_key
       ON public.environments (org_id, lower(btrim(normalize(translate(name, ${ZERO_WIDTH}, ''), NFC))));
     CREATE INDEX environments_copied_from_idx ON public.environments (org_id, copied_from);
     ${rls('environments')}
     ${tenantPolicy('environments')}
     GRANT SELECT, INSERT (org_id, id, name, key, oncall_enabled, copied_from), UPDATE (name, oncall_enabled), DELETE
       ON public.environments TO dozor_app;
     GRANT SELECT (org_id, id) ON public.environments TO dozor_system;`,

    // An array has no foreign key: every element must be an environment of the same company when it is added. The rows are locked like
    // by a foreign key. An element that was there before may stay after its environment was deleted: it grants nothing, and it must not
    // block other edits. The message names no value. Runs with the rights and the policies of the caller.
    `CREATE FUNCTION public.check_env_refs() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     DECLARE
       ids uuid[];
       old_ids uuid[] := '{}';
       added uuid[];
       found_rows integer;
     BEGIN
       IF TG_ARGV[0] = 'env_scope' THEN ids := NEW.env_scope; ELSE ids := NEW.env_ids; END IF;
       IF ids IS NULL THEN RETURN NEW; END IF;
       IF TG_OP = 'UPDATE' THEN
         IF NEW.org_id = OLD.org_id THEN
           IF TG_ARGV[0] = 'env_scope' THEN old_ids := OLD.env_scope; ELSE old_ids := OLD.env_ids; END IF;
         END IF;
       END IF;
       added := ARRAY(SELECT i FROM unnest(ids) AS i WHERE NOT i = ANY (old_ids));
       PERFORM 1 FROM public.environments e WHERE e.org_id = NEW.org_id AND e.id = ANY (added) FOR KEY SHARE;
       GET DIAGNOSTICS found_rows = ROW_COUNT;
       IF found_rows <> cardinality(added) OR cardinality(ids) <> (SELECT count(DISTINCT i) FROM unnest(ids) AS i) THEN
         RAISE EXCEPTION USING ERRCODE = 'foreign_key_violation', MESSAGE = 'unknown or repeated environment',
           TABLE = TG_TABLE_NAME, CONSTRAINT = TG_TABLE_NAME || '_env_refs';
       END IF;
       RETURN NEW;
     END $fn$;
     REVOKE ALL ON FUNCTION public.check_env_refs() FROM PUBLIC;`,

    // Only the person themselves can become a member (accepting an invite, creating a company): the INSERT policy also asks for the
    // own user id. Otherwise a company could add any account and read its users row.
    `CREATE TABLE public.memberships (
       ${orgId('memberships')},
       user_id uuid NOT NULL CONSTRAINT memberships_user_fkey REFERENCES public.users (id) ON DELETE RESTRICT,
       role text NOT NULL CONSTRAINT memberships_role_check CHECK (role IN ${ROLES}),
       ${envScope('memberships')},
       teams text[] NOT NULL DEFAULT '{}' CONSTRAINT memberships_teams_check
         CHECK (${idList('teams', 20)} AND NOT jsonb_path_exists(to_jsonb(teams), ${TEAMS})),
       created_at ${NOW},
       CONSTRAINT memberships_pkey PRIMARY KEY (org_id, user_id),
       CONSTRAINT memberships_owner_unlimited_check CHECK (role <> 'owner' OR scope_kind = 'all')
     );
     CREATE INDEX memberships_user_idx ON public.memberships (user_id);
     ${envIdsTrigger('memberships', 'env_scope')}
     ${rls('memberships')}
     ${policy('memberships', 'tenant_read', 'SELECT', byOrg)}
     ${policy('memberships', 'tenant_update', 'UPDATE', byOrg, byOrg)}
     ${policy('memberships', 'tenant_delete', 'DELETE', byOrg)}
     ${policy('memberships', 'tenant_join', 'INSERT', null, `${byOrg} AND user_id = ${USER}`)}
     ${policy('memberships', 'own_read', 'SELECT', `${ORG} IS NULL AND user_id = ${USER}`)}
     ${policy('orgs', 'own_read', 'SELECT', `${ORG} IS NULL AND EXISTS (SELECT 1 FROM public.memberships m WHERE m.org_id = orgs.id AND m.user_id = ${USER})`)}
     ${policy('users', 'member_read', 'SELECT', `EXISTS (SELECT 1 FROM public.memberships m WHERE m.user_id = users.id AND m.org_id = ${ORG})`)}
     GRANT SELECT, INSERT (org_id, user_id, role, scope_kind, env_scope, teams), UPDATE (role, scope_kind, env_scope, teams), DELETE
       ON public.memberships TO dozor_app;`,

    // invited_by is a member of the same company. When the inviter leaves it becomes NULL and the invite is unusable (Q-51). The scope of
    // an invite and of a token cannot be changed: read it through intersectEnvScope, which drops environments that were deleted.
    `CREATE TABLE public.invites (
       ${orgId('invites')},
       id uuid NOT NULL,
       email public.citext NOT NULL CONSTRAINT invites_email_check CHECK (${email('email')}),
       role text NOT NULL CONSTRAINT invites_role_check CHECK (role IN ('admin', 'engineer', 'viewer')),
       ${envScope('invites')},
       invited_by uuid,
       ${tokenHash('invites')},
       created_at ${NOW},
       expires_at ${TIME} NOT NULL,
       accepted_at ${TIME},
       ${pkey('invites')},
       CONSTRAINT invites_invited_by_fkey FOREIGN KEY (org_id, invited_by)
         REFERENCES public.memberships (org_id, user_id) ON DELETE SET NULL (invited_by)
     );
     CREATE INDEX invites_email_idx ON public.invites (org_id, email);
     CREATE INDEX invites_invited_by_idx ON public.invites (org_id, invited_by);
     CREATE INDEX invites_expires_idx ON public.invites (expires_at);
     ${envIdsTrigger('invites', 'env_scope')}
     ${rls('invites')}
     ${tenantPolicy('invites')}
     ${byHash('invites')}
     GRANT SELECT, INSERT (org_id, id, email, role, scope_kind, env_scope, invited_by, token_hash, expires_at, accepted_at),
       UPDATE (token_hash, expires_at, accepted_at), DELETE ON public.invites TO dozor_app;`,

    // created_by becomes NULL when the creator leaves: the token has no rights then (Q-39), also after the person comes back.
    `CREATE TABLE public.api_tokens (
       ${orgId('api_tokens')},
       id uuid NOT NULL,
       name text NOT NULL CONSTRAINT api_tokens_name_check CHECK (${label('name', 120)}),
       ${tokenHash('api_tokens')},
       mask text NOT NULL CONSTRAINT api_tokens_mask_check CHECK (${label('mask', 32)}),
       scopes text[] NOT NULL CONSTRAINT api_tokens_scopes_check
         CHECK (${scopeList} AND cardinality(scopes) >= 1 AND ${idList('scopes', 7)} AND ${scopesOnce}),
       ${envScope('api_tokens')},
       created_by uuid,
       created_at ${NOW},
       expires_at ${TIME},
       last_used_at ${TIME},
       ${pkey('api_tokens')},
       CONSTRAINT api_tokens_created_by_fkey FOREIGN KEY (org_id, created_by)
         REFERENCES public.memberships (org_id, user_id) ON DELETE SET NULL (created_by)
     );
     CREATE INDEX api_tokens_created_by_idx ON public.api_tokens (org_id, created_by);
     ${envIdsTrigger('api_tokens', 'env_scope')}
     ${rls('api_tokens')}
     ${tenantPolicy('api_tokens')}
     ${byHash('api_tokens')}
     GRANT SELECT, INSERT (org_id, id, name, token_hash, mask, scopes, scope_kind, env_scope, created_by, expires_at, last_used_at),
       UPDATE (name, last_used_at), DELETE ON public.api_tokens TO dozor_app;`,

    `CREATE TABLE public.agents (
       ${orgId('agents')},
       id uuid NOT NULL,
       name text NOT NULL CONSTRAINT agents_name_check CHECK (${label('name', 120)}),
       ${tokenHash('agents')},
       version text CONSTRAINT agents_version_check CHECK (length(version) <= 64),
       env_ids uuid[] NOT NULL CONSTRAINT agents_env_ids_check CHECK (cardinality(env_ids) >= 1 AND ${idList('env_ids', 100)}),
       last_seen_at ${TIME},
       ip inet,
       status text NOT NULL DEFAULT 'offline' CONSTRAINT agents_status_check CHECK (status IN ('online', 'offline')),
       created_at ${NOW},
       ${pkey('agents')}
     );
     ${envIdsTrigger('agents', 'env_ids')}
     ${rls('agents')}
     ${tenantPolicy('agents')}
     ${byHash('agents')}
     GRANT SELECT, INSERT (org_id, id, name, token_hash, version, env_ids, last_seen_at, ip, status),
       UPDATE (name, token_hash, version, env_ids, last_seen_at, ip, status), DELETE ON public.agents TO dozor_app;
     GRANT SELECT (org_id, id, status, last_seen_at), UPDATE (status) ON public.agents TO dozor_system;`,

    // Append only, the time comes from the database. No foreign keys to the actor, the object and the environment: the entry outlives them.
    `CREATE TABLE public.audit_log (
       ${orgId('audit_log')},
       id uuid NOT NULL,
       actor_type text NOT NULL CONSTRAINT audit_log_actor_type_check CHECK (actor_type IN ('user', 'token', 'system')),
       actor_id uuid,
       action text NOT NULL CONSTRAINT audit_log_action_check CHECK (${label('action', 100)}),
       object_type text NOT NULL CONSTRAINT audit_log_object_type_check CHECK (${label('object_type', 100)}),
       object_id text CONSTRAINT audit_log_object_id_check CHECK (length(object_id) <= 200),
       env_id uuid,
       diff jsonb CONSTRAINT audit_log_diff_check CHECK (jsonb_typeof(diff) = 'object' AND pg_column_size(diff) <= 1048576),
       source text NOT NULL CONSTRAINT audit_log_source_check CHECK (source IN ('web', 'ios', 'android', 'api')),
       at ${NOW},
       ${pkey('audit_log')},
       CONSTRAINT audit_log_actor_check CHECK (actor_type = 'system' OR actor_id IS NOT NULL)
     );
     CREATE INDEX audit_log_at_idx ON public.audit_log (org_id, at DESC, id DESC);
     CREATE INDEX audit_log_actor_idx ON public.audit_log (org_id, actor_id, at DESC);
     CREATE INDEX audit_log_env_idx ON public.audit_log (org_id, env_id, at DESC);
     CREATE INDEX audit_log_object_idx ON public.audit_log (org_id, object_type, object_id, at DESC);
     CREATE INDEX audit_log_object_id_idx ON public.audit_log (org_id, object_id, at DESC);
     ${rls('audit_log')}
     ${policy('audit_log', 'tenant_read', 'SELECT', byOrg)}
     ${policy('audit_log', 'tenant_append', 'INSERT', null, byOrg)}
     GRANT SELECT, INSERT (org_id, id, actor_type, actor_id, action, object_type, object_id, env_id, diff, source)
       ON public.audit_log TO dozor_app;`,

    // Unique within the company only: two companies may both be confirming a domain and must not see it.
    `CREATE TABLE public.domain_verifications (
       ${orgId('domain_verifications')},
       id uuid NOT NULL,
       domain text NOT NULL CONSTRAINT domain_verifications_domain_check
         CHECK (length(domain) BETWEEN 1 AND 253 AND domain = lower(domain) AND domain ~ '^[a-z0-9_-]+([.][a-z0-9_-]+)+$'),
       method text NOT NULL CONSTRAINT domain_verifications_method_check CHECK (method IN ('dns', 'file')),
       challenge text NOT NULL CONSTRAINT domain_verifications_challenge_check CHECK (length(challenge) BETWEEN 16 AND 128),
       verified_at ${TIME},
       last_checked_at ${TIME},
       created_at ${NOW},
       ${pkey('domain_verifications')},
       CONSTRAINT domain_verifications_domain_key UNIQUE (org_id, domain)
     );
     ${rls('domain_verifications')}
     ${tenantPolicy('domain_verifications')}
     GRANT SELECT, INSERT (org_id, id, domain, method, challenge, verified_at, last_checked_at),
       UPDATE (verified_at, last_checked_at), DELETE ON public.domain_verifications TO dozor_app;`,
  ],
  down: [
    `DROP POLICY member_read ON public.users;
     DROP POLICY own_read ON public.orgs;
     DROP TABLE public.domain_verifications, public.audit_log, public.agents, public.api_tokens, public.invites, public.memberships,
       public.environments, public.org_settings, public.orgs;
     DROP FUNCTION public.check_env_refs();`,
  ],
});
