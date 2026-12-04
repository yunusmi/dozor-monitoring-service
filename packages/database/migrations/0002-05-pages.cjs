'use strict';
// Status pages (page, components, updates, subscribers), SLOs and deploy marks.
const { NOW, PUBLIC_KEY, TIME, idList, label, migration, notUuid, policy, rls, tenantPolicy } = require('../config/migration.cjs');

const orgId = (table) => `org_id uuid NOT NULL CONSTRAINT ${table}_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE`;
const pkey = (table) => `CONSTRAINT ${table}_pkey PRIMARY KEY (org_id, id)`;
const ofPage = (table) =>
  `CONSTRAINT ${table}_page_fkey FOREIGN KEY (org_id, page_id) REFERENCES public.status_pages (org_id, id) ON DELETE CASCADE`;
const json = (column, type, max) => `jsonb_typeof(${column}) = '${type}' AND octet_length(${column}::text) <= ${max}`;
const DOMAIN = "'^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]{2,63}$'";

module.exports = migration(__filename, {
  up: [
    // The public address: a slug, unique across companies like the slug of a company, and a custom domain, unique only once verified (an
    // unverified claim must not block the real owner of the domain). A verification belongs to the domain it was made for: another domain
    // is unverified again unless the same change sets a new verification time (status_pages_domain). A visitor finds the page before the
    // company is known (app.lookup_public), the rest is read in the scope of the company.
    `CREATE TABLE public.status_pages (
       ${orgId('status_pages')},
       id uuid NOT NULL,
       name text NOT NULL CONSTRAINT status_pages_name_check CHECK (${label('name', 120)}),
       slug text NOT NULL CONSTRAINT status_pages_slug_key UNIQUE
         CONSTRAINT status_pages_slug_check CHECK (length(slug) BETWEEN 3 AND 40 AND slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND ${notUuid('slug')}),
       custom_domain text CONSTRAINT status_pages_custom_domain_check CHECK (length(custom_domain) <= 253 AND custom_domain ~ ${DOMAIN}),
       domain_verified_at ${TIME},
       options jsonb NOT NULL CONSTRAINT status_pages_options_check CHECK (${json('options', 'object', 65536)}),
       created_at ${NOW},
       updated_at ${NOW},
       ${pkey('status_pages')},
       CONSTRAINT status_pages_verified_check CHECK (domain_verified_at IS NULL OR custom_domain IS NOT NULL)
     );
     CREATE UNIQUE INDEX status_pages_custom_domain_key ON public.status_pages (custom_domain) WHERE domain_verified_at IS NOT NULL;
     CREATE TRIGGER status_pages_touch BEFORE UPDATE ON public.status_pages FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     CREATE FUNCTION public.reset_domain_verification() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     BEGIN
       IF NEW.custom_domain IS DISTINCT FROM OLD.custom_domain AND NEW.domain_verified_at IS NOT DISTINCT FROM OLD.domain_verified_at THEN
         NEW.domain_verified_at := NULL;
       END IF;
       RETURN NEW;
     END $fn$;
     REVOKE ALL ON FUNCTION public.reset_domain_verification() FROM PUBLIC;
     CREATE TRIGGER status_pages_domain BEFORE UPDATE OF custom_domain ON public.status_pages
       FOR EACH ROW EXECUTE FUNCTION public.reset_domain_verification();
     ${rls('status_pages')}
     ${tenantPolicy('status_pages')}
     ${policy('status_pages', 'lookup_public', 'SELECT', `slug = ${PUBLIC_KEY} OR (custom_domain = ${PUBLIC_KEY} AND domain_verified_at IS NOT NULL)`)}
     GRANT SELECT, INSERT (org_id, id, name, slug, custom_domain, domain_verified_at, options),
       UPDATE (name, slug, custom_domain, domain_verified_at, options), DELETE ON public.status_pages TO dozor_app;`,

    `CREATE TABLE public.status_components (
       ${orgId('status_components')},
       id uuid NOT NULL,
       page_id uuid NOT NULL,
       name text NOT NULL CONSTRAINT status_components_name_check CHECK (${label('name', 120)}),
       position integer NOT NULL CONSTRAINT status_components_position_check CHECK (position BETWEEN 0 AND 99),
       service_ids uuid[] NOT NULL DEFAULT '{}' CONSTRAINT status_components_service_ids_check CHECK (${idList('service_ids', 1000)}),
       ${pkey('status_components')},
       CONSTRAINT status_components_position_key UNIQUE (org_id, page_id, position) DEFERRABLE INITIALLY IMMEDIATE,
       ${ofPage('status_components')}
     );
     CREATE TRIGGER status_components_refs BEFORE INSERT OR UPDATE OF org_id, service_ids ON public.status_components
       FOR EACH ROW EXECUTE FUNCTION public.check_service_ids();
     ${rls('status_components')}
     ${tenantPolicy('status_components')}
     GRANT SELECT, INSERT (org_id, id, page_id, name, position, service_ids), UPDATE (name, position, service_ids), DELETE
       ON public.status_components TO dozor_app;`,

    // Published history of a page, with the time of the database.
    `CREATE TABLE public.status_updates (
       ${orgId('status_updates')},
       id uuid NOT NULL,
       page_id uuid NOT NULL,
       incident_id uuid,
       state text NOT NULL CONSTRAINT status_updates_state_check
         CHECK (state IN ('investigating', 'identified', 'monitoring', 'resolved', 'maintenance')),
       message text NOT NULL CONSTRAINT status_updates_message_check CHECK (length(message) <= 4000),
       at ${NOW},
       ${pkey('status_updates')},
       ${ofPage('status_updates')},
       CONSTRAINT status_updates_incident_fkey FOREIGN KEY (org_id, incident_id)
         REFERENCES public.incidents (org_id, id) ON DELETE SET NULL (incident_id)
     );
     CREATE INDEX status_updates_page_idx ON public.status_updates (org_id, page_id, at DESC);
     CREATE INDEX status_updates_incident_idx ON public.status_updates (org_id, incident_id);
     ${rls('status_updates')}
     ${tenantPolicy('status_updates')}
     GRANT SELECT, INSERT (org_id, id, page_id, incident_id, state, message) ON public.status_updates TO dozor_app;`,

    // component_ids: components of the same page; only new elements are checked, like every list of ids.
    `CREATE TABLE public.subscribers (
       ${orgId('subscribers')},
       id uuid NOT NULL,
       page_id uuid NOT NULL,
       type text NOT NULL CONSTRAINT subscribers_type_check CHECK (type IN ('email', 'telegram', 'webhook', 'rss')),
       value text NOT NULL CONSTRAINT subscribers_value_check CHECK (${label('value', 2048)}),
       component_ids uuid[] NOT NULL DEFAULT '{}' CONSTRAINT subscribers_component_ids_check CHECK (${idList('component_ids', 100)}),
       confirmed_at ${TIME},
       unsubscribed_at ${TIME},
       created_at ${NOW},
       ${pkey('subscribers')},
       CONSTRAINT subscribers_value_key UNIQUE (org_id, page_id, type, value),
       ${ofPage('subscribers')}
     );
     CREATE FUNCTION public.check_subscriber_components() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     DECLARE
       found_rows integer;
       old_ids uuid[] := '{}';
       added uuid[];
     BEGIN
       IF TG_OP = 'UPDATE' THEN
         IF NEW.org_id = OLD.org_id AND NEW.page_id = OLD.page_id THEN old_ids := OLD.component_ids; END IF;
       END IF;
       added := ARRAY(SELECT i FROM unnest(NEW.component_ids) AS i WHERE NOT i = ANY (old_ids));
       PERFORM 1 FROM public.status_components c WHERE c.org_id = NEW.org_id AND c.page_id = NEW.page_id AND c.id = ANY (added) FOR KEY SHARE;
       GET DIAGNOSTICS found_rows = ROW_COUNT;
       IF found_rows <> cardinality(added)
          OR cardinality(NEW.component_ids) <> (SELECT count(DISTINCT i) FROM unnest(NEW.component_ids) AS i) THEN
         RAISE EXCEPTION USING ERRCODE = 'foreign_key_violation', MESSAGE = 'unknown or repeated component', TABLE = 'subscribers',
           CONSTRAINT = 'subscribers_component_refs';
       END IF;
       RETURN NEW;
     END $fn$;
     REVOKE ALL ON FUNCTION public.check_subscriber_components() FROM PUBLIC;
     CREATE TRIGGER subscribers_refs BEFORE INSERT OR UPDATE OF org_id, page_id, component_ids ON public.subscribers
       FOR EACH ROW EXECUTE FUNCTION public.check_subscriber_components();
     ${rls('subscribers')}
     ${tenantPolicy('subscribers')}
     GRANT SELECT, INSERT (org_id, id, page_id, type, value, component_ids, confirmed_at), UPDATE (component_ids, confirmed_at, unsubscribed_at),
       DELETE ON public.subscribers TO dozor_app;`,

    `CREATE TABLE public.slos (
       ${orgId('slos')},
       id uuid NOT NULL,
       name text NOT NULL CONSTRAINT slos_name_check CHECK (${label('name', 120)}),
       service_ids uuid[] NOT NULL CONSTRAINT slos_service_ids_check CHECK (cardinality(service_ids) >= 1 AND ${idList('service_ids', 1000)}),
       sli jsonb NOT NULL CONSTRAINT slos_sli_check CHECK (${json('sli', 'object', 65536)}),
       target numeric(6, 3) NOT NULL CONSTRAINT slos_target_check CHECK (target > 0 AND target <= 100),
       window_days integer NOT NULL DEFAULT 30 CONSTRAINT slos_window_check CHECK (window_days BETWEEN 1 AND 400),
       created_at ${NOW},
       updated_at ${NOW},
       ${pkey('slos')}
     );
     CREATE TRIGGER slos_refs BEFORE INSERT OR UPDATE OF org_id, service_ids ON public.slos FOR EACH ROW EXECUTE FUNCTION public.check_service_ids();
     CREATE TRIGGER slos_touch BEFORE UPDATE ON public.slos FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('slos')}
     ${tenantPolicy('slos')}
     GRANT SELECT, INSERT (org_id, id, name, service_ids, sli, target, window_days), UPDATE (name, service_ids, sli, target, window_days), DELETE
       ON public.slos TO dozor_app;`,

    // deployed_by is what CI says (a name or a login), not an account.
    `CREATE TABLE public.deploys (
       ${orgId('deploys')},
       id uuid NOT NULL,
       env_id uuid NOT NULL,
       service_id uuid NOT NULL,
       version text NOT NULL CONSTRAINT deploys_version_check CHECK (${label('version', 100)}),
       deployed_by text NOT NULL CONSTRAINT deploys_deployed_by_check CHECK (${label('deployed_by', 200)}),
       source text NOT NULL CONSTRAINT deploys_source_check CHECK (source IN ('ci', 'manual')),
       at ${NOW},
       ${pkey('deploys')},
       CONSTRAINT deploys_env_fkey FOREIGN KEY (org_id, env_id) REFERENCES public.environments (org_id, id) ON DELETE CASCADE,
       CONSTRAINT deploys_service_fkey FOREIGN KEY (org_id, service_id) REFERENCES public.services (org_id, id) ON DELETE CASCADE
     );
     CREATE INDEX deploys_service_idx ON public.deploys (org_id, service_id, env_id, at DESC);
     CREATE INDEX deploys_env_idx ON public.deploys (org_id, env_id);
     ${rls('deploys')}
     ${tenantPolicy('deploys')}
     GRANT SELECT, INSERT (org_id, id, env_id, service_id, version, deployed_by, source) ON public.deploys TO dozor_app;`,
  ],
  down: [
    `DROP TABLE public.deploys, public.slos, public.subscribers, public.status_updates, public.status_components, public.status_pages;
     DROP FUNCTION public.check_subscriber_components(), public.reset_domain_verification();`,
  ],
});
