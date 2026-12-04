'use strict';
// Archived environments grant nothing (Q-65, T-177).
// 1. check_env_refs: an element that is ADDED to env_scope (memberships, invites, api_tokens) or env_ids (agents) must be an environment
//    of the company that is not archived; an archived one is refused like an unknown one. An element that was there before stays, as for
//    a deleted environment: a restore within 30 days brings the scopes back as they were.
// 2. The janitor of the worker (apps/worker/src/janitor) strips the ids of environments archived more than 30 days ago from the scopes,
//    in the scope of the company as dozor_app (dozor_system only finds the companies). memberships.env_scope is already writable by the
//    app; invites and api_tokens get UPDATE (env_scope) here. The API never writes them: the scope of an invite or a token is fixed when
//    it is made, the janitor only ever removes ids.
const { migration } = require('../config/migration.cjs');

const FUNCTION_HEAD = `CREATE OR REPLACE FUNCTION public.check_env_refs() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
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
       added := ARRAY(SELECT i FROM unnest(ids) AS i WHERE NOT i = ANY (old_ids));`;
const FUNCTION_TAIL = `
       GET DIAGNOSTICS found_rows = ROW_COUNT;
       IF found_rows <> cardinality(added) OR cardinality(ids) <> (SELECT count(DISTINCT i) FROM unnest(ids) AS i) THEN
         RAISE EXCEPTION USING ERRCODE = 'foreign_key_violation', MESSAGE = 'unknown or repeated environment',
           TABLE = TG_TABLE_NAME, CONSTRAINT = TG_TABLE_NAME || '_env_refs';
       END IF;
       RETURN NEW;
     END $fn$;`;
// The lookup of 0001-02 and the one of this migration. KEY SHARE as before (a stronger lock would deadlock a member PATCH against an
// archive, which locks the environment first and the memberships after it); the archive and the writers of scopes are serialised on
// the row of the company by the API.
const BEFORE = `
       PERFORM 1 FROM public.environments e WHERE e.org_id = NEW.org_id AND e.id = ANY (added) FOR KEY SHARE;`;
const AFTER = `
       PERFORM 1 FROM public.environments e WHERE e.org_id = NEW.org_id AND e.id = ANY (added) AND e.archived_at IS NULL FOR KEY SHARE;`;

module.exports = migration(__filename, {
  up: [
    `${FUNCTION_HEAD}${AFTER}${FUNCTION_TAIL}
     GRANT UPDATE (env_scope) ON public.invites, public.api_tokens TO dozor_app;`,
  ],
  down: [
    `REVOKE UPDATE (env_scope) ON public.invites, public.api_tokens FROM dozor_app;
     ${FUNCTION_HEAD}${BEFORE}${FUNCTION_TAIL}`,
  ],
});
