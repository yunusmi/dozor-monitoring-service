'use strict';
// Expired idempotency keys are deleted (T-358, found during the T-319 review): nothing removed a key after its 24 h (IDEMPOTENCY_TTL_MS of
// apps/api/src/app/idempotency.ts, written as expires_at), so stored answers and request hashes lived forever. The janitor of the worker
// (apps/worker/src/jobs/janitor) deletes them in bounded batches as dozor_system, which finds them across companies and accounts by
// idempotency_keys_expires_idx / account_idempotency_keys_expires_idx (0001-04; no new index).
// dozor_system gets exactly what that DELETE reads: the key columns of the join and expires_at, and DELETE. No UPDATE, so it takes no row
// lock before the DELETE (SKIP LOCKED needs an UPDATE right); see the statements of the janitor.
// dozor_system bypasses row level security, so no policy can narrow that DELETE: the trigger <table>_delete_expired_only refuses (42501) a
// DELETE by dozor_system of a key that has not expired by the clock of the database (expires_at >= now()). The API's own deletes as
// dozor_app (an expired key taken again, a key given up by a failed probe) and the cascades of a deleted company or account (owner) are
// not limited.
//
// Deploy order: this migration, then the worker of T-358. The API is unchanged; the worker of before T-358 does not use the grants.
// Rollback order: the worker first (its janitor step fails on 42501 and is logged, nothing else stops), then this down. Nothing to undo in
// the data: deleted keys were expired, and a request with the same key simply runs again.
const { migration } = require('../config/migration.cjs');

const TABLES = ['idempotency_keys', 'account_idempotency_keys'];
const READ = {
  idempotency_keys: 'org_id, actor_type, actor_id, key_hash, expires_at',
  account_idempotency_keys: 'user_id, key_hash, expires_at',
};
const trigger = (table) =>
  `CREATE TRIGGER ${table}_delete_expired_only BEFORE DELETE ON public.${table} FOR EACH ROW WHEN (OLD.expires_at >= now())
       EXECUTE FUNCTION public.idempotency_delete_expired_only();`;

module.exports = migration(__filename, {
  up: [
    `CREATE FUNCTION public.idempotency_delete_expired_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     BEGIN
       IF current_user = 'dozor_system' THEN
         RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege', MESSAGE = 'the janitor deletes expired keys only', TABLE = TG_TABLE_NAME;
       END IF;
       RETURN OLD;
     END $fn$;
     REVOKE ALL ON FUNCTION public.idempotency_delete_expired_only() FROM PUBLIC;
     ${TABLES.map(trigger).join('\n     ')}
     ${TABLES.map((table) => `GRANT SELECT (${READ[table]}), DELETE ON public.${table} TO dozor_system;`).join('\n     ')}`,
  ],
  down: [
    `${TABLES.map((table) => `REVOKE SELECT (${READ[table]}), DELETE ON public.${table} FROM dozor_system;`).join('\n     ')}
     ${TABLES.map((table) => `DROP TRIGGER ${table}_delete_expired_only ON public.${table};`).join('\n     ')}
     DROP FUNCTION public.idempotency_delete_expired_only();`,
  ],
});
