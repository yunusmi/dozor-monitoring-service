'use strict';
// Services, addresses per environment, dependencies, checks and secrets of a company.
const { HASH, NOW, TIME, envelope, idList, label, migration, notUuid, policy, rls, tenantPolicy } = require('../config/migration.cjs');

const orgId = (table) => `org_id uuid NOT NULL CONSTRAINT ${table}_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE`;
const pkey = (table) => `CONSTRAINT ${table}_pkey PRIMARY KEY (org_id, id)`;

// Addresses, as a list of what is allowed: `http(s)://host[:port][/...]` or, for databases and brokers, `host[:port]`, also several with
// commas. A host is letters, digits, dots, hyphens and underscores, or an IPv6 address. Nothing else has a place here: no other scheme, no
// `https:host` and `https:///host` (URL parsers repair them into other addresses), no credentials, no percent-encoding in the host.
const HOST = '[a-z0-9._-]+';
const URL_IP6 = '[[][0-9a-f:.]+[]]';
const PLAIN_IP6 = '[0-9a-f]*:[0-9a-f]*:[0-9a-f:.]*';
const PORT = '(:[0-9]{1,5})?';
// Visible ASCII without the backslash.
const anyUrl = `base_url ~* '^https?://(${HOST}|${URL_IP6})${PORT}([/?#][]!-[^-~]*)?$'`;
const hostItem = `((${HOST}|${URL_IP6})${PORT}|${PLAIN_IP6})`;
// `http:0` or `https:443` would be the host "http" with a port: a scheme written without slashes is refused in this form.
const anyHosts = `base_url ~* '^${hostItem}(,${hostItem})*$' AND base_url !~* '(^|,)https?:'`;
// Only checks through an agent may use http://, IP addresses (Q-39) and host names with "_" (Q-51). A host whose last label is a number
// (also hexadecimal) is an IP address for every URL parser.
const NUMERIC = '([a-z0-9.-]*[.])?([0-9]+|0x[0-9a-f]*)[.]?';
const cloudUrl = `base_url ~* '^https://[a-z0-9.-]+([:/?#]|$)' AND base_url !~* '^https://${NUMERIC}([:/?#]|$)'`;
const cloudItem = `[a-z0-9.-]+${PORT}`;
const cloudHosts = `base_url ~* '^${cloudItem}(,${cloudItem})*$' AND base_url !~* '(^|,)${NUMERIC}(:|,|$)'`;
const addressCheck =
  `length(base_url) <= 2048 AND ((${anyUrl} AND (address_via = 'agent' OR (${cloudUrl}))) OR ` +
  `(${anyHosts} AND (address_via = 'agent' OR (${cloudHosts}))))`;

module.exports = migration(__filename, {
  up: [
    // A deploy names a service by id or by name: a name must not look like an id.
    `CREATE TABLE public.services (
       ${orgId('services')},
       id uuid NOT NULL,
       name text NOT NULL CONSTRAINT services_name_check CHECK (${label('name', 120)} AND ${notUuid('name')}),
       type text NOT NULL CONSTRAINT services_type_check
         CHECK (type IN ('http', 'postgres', 'redis', 'rabbitmq', 'kafka', 'server', 'cron', 'k8s')),
       owner_team text CONSTRAINT services_owner_team_check CHECK (${label('owner_team', 80)}),
       managed_by text CONSTRAINT services_managed_by_check CHECK (managed_by IN ('terraform')),
       created_at ${NOW},
       ${pkey('services')},
       CONSTRAINT services_name_key UNIQUE (org_id, name)
     );
     ${rls('services')}
     ${tenantPolicy('services')}
     GRANT SELECT, INSERT (org_id, id, name, type, owner_team, managed_by), UPDATE (name, owner_team, managed_by), DELETE
       ON public.services TO dozor_app;
     GRANT SELECT (org_id, id, type) ON public.services TO dozor_system;`,

    `CREATE TABLE public.service_envs (
       ${orgId('service_envs')},
       service_id uuid NOT NULL,
       env_id uuid NOT NULL,
       base_url text,
       address_via text NOT NULL DEFAULT 'cloud' CONSTRAINT service_envs_address_via_check CHECK (address_via IN ('cloud', 'agent')),
       enabled boolean NOT NULL DEFAULT true,
       CONSTRAINT service_envs_pkey PRIMARY KEY (org_id, service_id, env_id),
       CONSTRAINT service_envs_service_fkey FOREIGN KEY (org_id, service_id) REFERENCES public.services (org_id, id) ON DELETE CASCADE,
       CONSTRAINT service_envs_env_fkey FOREIGN KEY (org_id, env_id) REFERENCES public.environments (org_id, id) ON DELETE CASCADE,
       CONSTRAINT service_envs_address_check CHECK (${addressCheck})
     );
     CREATE INDEX service_envs_env_idx ON public.service_envs (org_id, env_id);
     ${rls('service_envs')}
     ${tenantPolicy('service_envs')}
     GRANT SELECT, INSERT, UPDATE (base_url, address_via, enabled), DELETE ON public.service_envs TO dozor_app;
     GRANT SELECT ON public.service_envs TO dozor_system;`,

    // An edge found by traffic counts only after a person confirmed it (Q-39); a manual edge is confirmed when it is made.
    `CREATE TABLE public.service_deps (
       ${orgId('service_deps')},
       service_id uuid NOT NULL,
       depends_on_id uuid NOT NULL,
       source text NOT NULL CONSTRAINT service_deps_source_check CHECK (source IN ('manual', 'traffic')),
       confirmed_at ${TIME},
       created_at ${NOW},
       CONSTRAINT service_deps_pkey PRIMARY KEY (org_id, service_id, depends_on_id),
       CONSTRAINT service_deps_service_fkey FOREIGN KEY (org_id, service_id) REFERENCES public.services (org_id, id) ON DELETE CASCADE,
       CONSTRAINT service_deps_depends_on_fkey FOREIGN KEY (org_id, depends_on_id) REFERENCES public.services (org_id, id) ON DELETE CASCADE,
       CONSTRAINT service_deps_self_check CHECK (service_id <> depends_on_id),
       CONSTRAINT service_deps_confirmed_check CHECK (source = 'traffic' OR confirmed_at IS NOT NULL)
     );
     CREATE INDEX service_deps_depends_on_idx ON public.service_deps (org_id, depends_on_id);
     ${rls('service_deps')}
     ${tenantPolicy('service_deps')}
     GRANT SELECT, INSERT (org_id, service_id, depends_on_id, source, confirmed_at), UPDATE (source, confirmed_at), DELETE
       ON public.service_deps TO dozor_app;`,

    // The heartbeat token: a hash for the lookup and an envelope to show the URL again (Q-42), never in config.
    `CREATE TABLE public.checks (
       ${orgId('checks')},
       id uuid NOT NULL,
       service_id uuid NOT NULL,
       kind text NOT NULL CONSTRAINT checks_kind_check
         CHECK (kind IN ('http', 'ssl', 'dns', 'tcp', 'postgres', 'redis', 'rabbitmq', 'kafka', 'k8s', 'node', 'heartbeat')),
       config jsonb NOT NULL CONSTRAINT checks_config_check
         CHECK (jsonb_typeof(config) = 'object' AND NOT config ? 'token' AND octet_length(config::text) <= 1048576),
       interval_s integer NOT NULL DEFAULT 30 CONSTRAINT checks_interval_check CHECK (interval_s BETWEEN 30 AND 86400),
       timeout_ms integer NOT NULL DEFAULT 5000 CONSTRAINT checks_timeout_check CHECK (timeout_ms BETWEEN 1 AND 600000),
       severity text NOT NULL DEFAULT 'critical' CONSTRAINT checks_severity_check CHECK (severity IN ('warning', 'critical')),
       run_from text[] NOT NULL CONSTRAINT checks_run_from_check CHECK (${idList('run_from', 20)}),
       env_ids uuid[] CONSTRAINT checks_env_ids_check CHECK (cardinality(env_ids) >= 1 AND ${idList('env_ids', 100)}),
       flap_n integer NOT NULL DEFAULT 2,
       flap_m integer NOT NULL DEFAULT 3,
       min_locations integer NOT NULL DEFAULT 2 CONSTRAINT checks_min_locations_check CHECK (min_locations BETWEEN 1 AND 10),
       heartbeat_token_hash bytea CONSTRAINT checks_heartbeat_token_hash_key UNIQUE
         CONSTRAINT checks_heartbeat_token_hash_check CHECK (octet_length(heartbeat_token_hash) = 32),
       heartbeat_token_enc bytea CONSTRAINT checks_heartbeat_token_enc_check CHECK (${envelope('heartbeat_token_enc')}),
       created_at ${NOW},
       updated_at ${NOW},
       ${pkey('checks')},
       CONSTRAINT checks_service_fkey FOREIGN KEY (org_id, service_id) REFERENCES public.services (org_id, id) ON DELETE CASCADE,
       CONSTRAINT checks_flap_check CHECK (flap_n BETWEEN 1 AND flap_m AND flap_m <= 20),
       CONSTRAINT checks_heartbeat_token_check CHECK ((kind = 'heartbeat') = (heartbeat_token_hash IS NOT NULL)
         AND (kind = 'heartbeat') = (heartbeat_token_enc IS NOT NULL)),
       CONSTRAINT checks_locations_check CHECK ((kind = 'heartbeat') = (cardinality(run_from) = 0))
     );
     CREATE INDEX checks_service_idx ON public.checks (org_id, service_id);
     CREATE TRIGGER checks_touch BEFORE UPDATE ON public.checks FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('checks')}
     ${tenantPolicy('checks')}
     ${policy('checks', 'lookup_hash', 'SELECT', `heartbeat_token_hash = ${HASH}`)}
     GRANT SELECT, INSERT (org_id, id, service_id, kind, config, interval_s, timeout_ms, severity, run_from, env_ids, flap_n, flap_m,
         min_locations, heartbeat_token_hash, heartbeat_token_enc),
       UPDATE (service_id, config, interval_s, timeout_ms, severity, run_from, env_ids, flap_n, flap_m, min_locations,
         heartbeat_token_hash, heartbeat_token_enc), DELETE ON public.checks TO dozor_app;
     GRANT SELECT (org_id, id, service_id, kind, interval_s, timeout_ms, run_from, env_ids, updated_at) ON public.checks TO dozor_system;`,

    // Arrays and references of a check: environments of its service, locations, agents of the same company, and no cloud location on an
    // address only an agent may use. Only new elements have to exist: one that was there before may stay after its environment or agent was
    // deleted, it runs nothing and must not block other edits. When the check moves to another service, an old environment may stay only
    // if it does not exist any more. The service row is locked, so that this and the next trigger cannot pass each other.
    `CREATE FUNCTION public.check_check_refs() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     DECLARE
       problem text;
       found_rows integer;
       old_envs uuid[] := '{}';
       old_from text[] := '{}';
       added uuid[];
     BEGIN
       PERFORM 1 FROM public.services s WHERE s.org_id = NEW.org_id AND s.id = NEW.service_id FOR NO KEY UPDATE;
       IF TG_OP = 'UPDATE' THEN
         IF NEW.org_id = OLD.org_id THEN
           old_from := OLD.run_from;
           old_envs := coalesce(OLD.env_ids, '{}');
           IF NEW.service_id <> OLD.service_id THEN
             old_envs := ARRAY(SELECT i FROM unnest(old_envs) AS i
               WHERE NOT EXISTS (SELECT 1 FROM public.environments e WHERE e.org_id = NEW.org_id AND e.id = i));
           END IF;
         END IF;
       END IF;
       IF NEW.env_ids IS NOT NULL THEN
         added := ARRAY(SELECT i FROM unnest(NEW.env_ids) AS i WHERE NOT i = ANY (old_envs));
         PERFORM 1 FROM public.service_envs e
           WHERE e.org_id = NEW.org_id AND e.service_id = NEW.service_id AND e.env_id = ANY (added) FOR KEY SHARE;
         GET DIAGNOSTICS found_rows = ROW_COUNT;
         IF found_rows <> cardinality(added) OR cardinality(NEW.env_ids) <> (SELECT count(DISTINCT i) FROM unnest(NEW.env_ids) AS i) THEN
           problem := 'checks_env_refs';
         END IF;
       END IF;
       IF EXISTS (SELECT 1 FROM unnest(NEW.run_from) AS l
                   WHERE l NOT IN ('fra', 'hel', 'msk')
                     AND l !~ '^agent:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
          OR cardinality(NEW.run_from) <> (SELECT count(DISTINCT l) FROM unnest(NEW.run_from) AS l) THEN
         problem := 'checks_location_refs';
       ELSE
         added := ARRAY(SELECT substr(l, 7)::uuid FROM unnest(NEW.run_from) AS l WHERE l LIKE 'agent:%' AND NOT l = ANY (old_from));
         PERFORM 1 FROM public.agents a WHERE a.org_id = NEW.org_id AND a.id = ANY (added) FOR KEY SHARE;
         GET DIAGNOSTICS found_rows = ROW_COUNT;
         IF found_rows <> cardinality(added) THEN problem := 'checks_agent_refs'; END IF;
       END IF;
       IF NEW.kind = 'http' AND NEW.run_from && ARRAY['fra', 'hel', 'msk'] AND EXISTS (
         SELECT 1 FROM public.service_envs e WHERE e.org_id = NEW.org_id AND e.service_id = NEW.service_id
            AND e.address_via = 'agent' AND (NEW.env_ids IS NULL OR e.env_id = ANY (NEW.env_ids))) THEN
         problem := 'checks_agent_address';
       END IF;
       IF problem IS NOT NULL THEN
         RAISE EXCEPTION USING ERRCODE = 'foreign_key_violation', MESSAGE = 'invalid reference of a check', TABLE = 'checks', CONSTRAINT = problem;
       END IF;
       RETURN NEW;
     END $fn$;
     REVOKE ALL ON FUNCTION public.check_check_refs() FROM PUBLIC;
     CREATE TRIGGER checks_refs BEFORE INSERT OR UPDATE OF org_id, service_id, kind, env_ids, run_from ON public.checks
       FOR EACH ROW EXECUTE FUNCTION public.check_check_refs();

     CREATE FUNCTION public.check_service_env_address() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     BEGIN
       PERFORM 1 FROM public.services s WHERE s.org_id = NEW.org_id AND s.id = NEW.service_id FOR NO KEY UPDATE;
       IF NEW.address_via = 'agent' AND EXISTS (
         SELECT 1 FROM public.checks c WHERE c.org_id = NEW.org_id AND c.service_id = NEW.service_id AND c.kind = 'http'
            AND c.run_from && ARRAY['fra', 'hel', 'msk'] AND (c.env_ids IS NULL OR NEW.env_id = ANY (c.env_ids))) THEN
         RAISE EXCEPTION USING ERRCODE = 'foreign_key_violation', MESSAGE = 'a cloud check uses this address',
           TABLE = 'service_envs', CONSTRAINT = 'service_envs_agent_address';
       END IF;
       RETURN NEW;
     END $fn$;
     REVOKE ALL ON FUNCTION public.check_service_env_address() FROM PUBLIC;
     CREATE TRIGGER service_envs_address BEFORE INSERT OR UPDATE OF org_id, service_id, env_id, address_via ON public.service_envs
       FOR EACH ROW EXECUTE FUNCTION public.check_service_env_address();`,

    `CREATE TABLE public.secrets (
       ${orgId('secrets')},
       id uuid NOT NULL,
       name text NOT NULL CONSTRAINT secrets_name_check CHECK (length(name) BETWEEN 1 AND 100 AND name ~ '^[A-Za-z0-9][A-Za-z0-9._-]*$'),
       type text NOT NULL CONSTRAINT secrets_type_check CHECK (type IN ('password', 'login', 'token', 'ca_cert')),
       used_by uuid[] NOT NULL DEFAULT '{}' CONSTRAINT secrets_used_by_check CHECK (${idList('used_by', 1000)}),
       created_at ${NOW},
       updated_at ${NOW},
       ${pkey('secrets')},
       CONSTRAINT secrets_name_key UNIQUE (org_id, name)
     );
     CREATE FUNCTION public.check_secret_refs() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     DECLARE
       found_rows integer;
       old_ids uuid[] := '{}';
       added uuid[];
     BEGIN
       IF TG_OP = 'UPDATE' THEN
         IF NEW.org_id = OLD.org_id THEN old_ids := OLD.used_by; END IF;
       END IF;
       added := ARRAY(SELECT i FROM unnest(NEW.used_by) AS i WHERE NOT i = ANY (old_ids));
       PERFORM 1 FROM public.checks c WHERE c.org_id = NEW.org_id AND c.id = ANY (added) FOR KEY SHARE;
       GET DIAGNOSTICS found_rows = ROW_COUNT;
       IF found_rows <> cardinality(added) OR cardinality(NEW.used_by) <> (SELECT count(DISTINCT i) FROM unnest(NEW.used_by) AS i) THEN
         RAISE EXCEPTION USING ERRCODE = 'foreign_key_violation', MESSAGE = 'unknown or repeated check', TABLE = 'secrets',
           CONSTRAINT = 'secrets_used_by_refs';
       END IF;
       RETURN NEW;
     END $fn$;
     REVOKE ALL ON FUNCTION public.check_secret_refs() FROM PUBLIC;
     CREATE TRIGGER secrets_refs BEFORE INSERT OR UPDATE OF org_id, used_by ON public.secrets
       FOR EACH ROW EXECUTE FUNCTION public.check_secret_refs();
     CREATE TRIGGER secrets_touch BEFORE UPDATE ON public.secrets FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('secrets')}
     ${tenantPolicy('secrets')}
     GRANT SELECT, INSERT (org_id, id, name, type, used_by), UPDATE (name, type, used_by), DELETE ON public.secrets TO dozor_app;`,

    // env_id NULL is the value common to all environments; NULLS NOT DISTINCT allows only one of it.
    `CREATE TABLE public.secret_values (
       ${orgId('secret_values')},
       id uuid NOT NULL,
       secret_id uuid NOT NULL,
       env_id uuid,
       value_enc bytea NOT NULL CONSTRAINT secret_values_value_check CHECK (${envelope('value_enc')}),
       created_at ${NOW},
       updated_at ${NOW},
       ${pkey('secret_values')},
       CONSTRAINT secret_values_secret_env_key UNIQUE NULLS NOT DISTINCT (org_id, secret_id, env_id),
       CONSTRAINT secret_values_secret_fkey FOREIGN KEY (org_id, secret_id) REFERENCES public.secrets (org_id, id) ON DELETE CASCADE,
       CONSTRAINT secret_values_env_fkey FOREIGN KEY (org_id, env_id) REFERENCES public.environments (org_id, id) ON DELETE CASCADE
     );
     CREATE INDEX secret_values_env_idx ON public.secret_values (org_id, env_id);
     CREATE TRIGGER secret_values_touch BEFORE UPDATE ON public.secret_values FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('secret_values')}
     ${tenantPolicy('secret_values')}
     GRANT SELECT, INSERT (org_id, id, secret_id, env_id, value_enc), UPDATE (value_enc), DELETE ON public.secret_values TO dozor_app;`,
  ],
  down: [
    `DROP TABLE public.secret_values, public.secrets, public.checks, public.service_deps, public.service_envs, public.services;
     DROP FUNCTION public.check_secret_refs();
     DROP FUNCTION public.check_service_env_address();
     DROP FUNCTION public.check_check_refs();`,
  ],
});
