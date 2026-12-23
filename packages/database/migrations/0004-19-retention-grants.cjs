'use strict';
// Retention grants of the janitor (T-329, split from T-058; Q-62 item 3, Q-65). The worker's janitor (apps/worker/src/jobs/janitor) gets
// exactly the rights its bounded DELETEs need, each guarded in the database itself, because dozor_system bypasses row level security and
// no policy can narrow what it deletes:
//  1. Ended account tokens (sessions, refresh_tokens, password_reset_tokens, pairing_codes, email_codes; Q-62: kept 90 days after they
//     ended). dozor_system: SELECT of the key and the columns that say when the row ended, and DELETE. Trigger <table>_delete_ended_only
//     refuses (42501) dozor_system a row that is still live (not expired, not revoked, used or consumed). An index on the time the row
//     ended (least of those columns) lets the janitor find them oldest first across accounts without reading the table.
//  2. The audit log (Q-62: 365 days). dozor_system: SELECT of org_id, id, at, action, object_type, object_id (never the actor, the diff
//     or the environment), and DELETE. Trigger audit_log_delete_expired_only refuses dozor_system an entry younger than 365 days, and the
//     newest entry per object_id of object_type service_dep and action agents.trafficDep (T-401: the only memory that a removed traffic
//     suggestion must not come back). The janitor walks one company at a time along audit_log_at_idx (no new index).
//  3. Deploys of an environment archived more than 30 days ago (Q-65). dozor_app: DELETE, the janitor in the scope of the company.
//     Trigger deploys_delete_archived_only refuses dozor_app (the API role too) a deploy whose environment is not archived more than 30 days
//     ago, read under the company's row level security. Cascades of a deleted service, environment or company run as the owner of the
//     table and are not limited.
//  4. Finished outbox rows (status sent, failed or expired; the retention is an open parameter of the janitor). dozor_system already has
//     DELETE on the outbox (T-310, realtime rows); outbox_delete_realtime_only now also lets it delete a finished row of another kind
//     created at least a day ago, and still refuses a pending one or a younger one. Index outbox_finished_idx finds them oldest first.
// The audit source `system` (Q-62 item 5) exists since 0003-99; the janitor's own audit rows need nothing new here.
//
// DEPLOY NOTE: the indexes are built inside the transaction of the migration (the frame) and hold SHARE on their table while they build:
// sign-ins and refreshes wait for the account token indexes, new notifications and delivery results for outbox_finished_idx (the outbox
// keeps every final row until this janitor runs). Run it in a quiet window, like 0003-21.
// Deploy order: this migration, then the worker of T-329. The API is unchanged; the worker of before T-329 does not use the grants.
// Rollback order: the worker first (its new steps then fail on 42501 and are logged), then this down. Nothing to undo in the data: what was
// deleted had ended, and the down takes back only rights, triggers, functions and indexes (the outbox function gets its body of 0003-92).
const { migration } = require('../config/migration.cjs');

/** The account token tables: what the janitor reads, when a row is still live (trigger), and when it ended (index, statements). */
const TOKENS = [
  { table: 'sessions', read: 'id, expires_at, revoked_at', live: 'OLD.revoked_at IS NULL', ended: 'least(expires_at, revoked_at)' },
  {
    table: 'refresh_tokens',
    read: 'id, expires_at, used_at, revoked_at',
    live: 'OLD.used_at IS NULL AND OLD.revoked_at IS NULL',
    ended: 'least(expires_at, used_at, revoked_at)',
  },
  { table: 'password_reset_tokens', read: 'id, expires_at, used_at', live: 'OLD.used_at IS NULL', ended: 'least(expires_at, used_at)' },
  { table: 'pairing_codes', read: 'id, expires_at, used_at', live: 'OLD.used_at IS NULL', ended: 'least(expires_at, used_at)' },
  { table: 'email_codes', read: 'id, expires_at, consumed_at', live: 'OLD.consumed_at IS NULL', ended: 'least(expires_at, consumed_at)' },
];
const AUDIT_READ = 'org_id, id, action, object_type, object_id, at';

/** The body of 0003-92, character for character: the down puts it back so the catalog is the one of before. */
const OUTBOX_BODY_0003_92 = `
     BEGIN
       IF current_user = 'dozor_system' AND OLD.kind <> 'realtime' THEN
         RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege', MESSAGE = 'the relay deletes realtime rows only', TABLE = 'outbox';
       END IF;
       RETURN OLD;
     END `;
const OUTBOX_BODY = `
     BEGIN
       IF current_user = 'dozor_system' AND OLD.kind <> 'realtime'
          AND (OLD.status = 'pending' OR OLD.created_at >= now() - interval '1 day') THEN
         RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege',
           MESSAGE = 'the relay deletes realtime rows, the janitor finished rows a day old only', TABLE = 'outbox';
       END IF;
       RETURN OLD;
     END `;
const outboxFunction = (body) =>
  `CREATE OR REPLACE FUNCTION public.outbox_delete_realtime_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$${body}$fn$;`;

module.exports = migration(__filename, {
  up: [
    `CREATE FUNCTION public.token_delete_ended_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     BEGIN
       IF current_user = 'dozor_system' THEN
         RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege', MESSAGE = 'the janitor deletes ended rows only', TABLE = TG_TABLE_NAME;
       END IF;
       RETURN OLD;
     END $fn$;
     REVOKE ALL ON FUNCTION public.token_delete_ended_only() FROM PUBLIC;
     ${TOKENS.map(
       (t) => `CREATE TRIGGER ${t.table}_delete_ended_only BEFORE DELETE ON public.${t.table} FOR EACH ROW
       WHEN (${t.live} AND OLD.expires_at >= now()) EXECUTE FUNCTION public.token_delete_ended_only();
     CREATE INDEX ${t.table}_ended_idx ON public.${t.table} ((${t.ended}));
     GRANT SELECT (${t.read}), DELETE ON public.${t.table} TO dozor_system;`,
     ).join('\n     ')}`,

    `CREATE FUNCTION public.audit_log_delete_expired_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     BEGIN
       IF current_user = 'dozor_system' AND (OLD.at >= now() - interval '365 days' OR NOT EXISTS (
            SELECT 1 FROM public.audit_log n
             WHERE n.org_id = OLD.org_id AND n.object_type = OLD.object_type AND n.object_id = OLD.object_id AND n.action = OLD.action
               AND (n.at, n.id) > (OLD.at, OLD.id))) THEN
         RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege', MESSAGE = 'the janitor deletes audit entries a year old only', TABLE = 'audit_log';
       END IF;
       RETURN OLD;
     END $fn$;
     REVOKE ALL ON FUNCTION public.audit_log_delete_expired_only() FROM PUBLIC;
     CREATE TRIGGER audit_log_delete_expired_only BEFORE DELETE ON public.audit_log FOR EACH ROW
       WHEN (OLD.at >= now() - interval '365 days' OR (OLD.object_type = 'service_dep' AND OLD.action = 'agents.trafficDep'))
       EXECUTE FUNCTION public.audit_log_delete_expired_only();
     GRANT SELECT (${AUDIT_READ}), DELETE ON public.audit_log TO dozor_system;`,

    `CREATE FUNCTION public.deploys_delete_archived_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     BEGIN
       IF current_user = 'dozor_app' AND NOT EXISTS (
            SELECT 1 FROM public.environments e
             WHERE e.org_id = OLD.org_id AND e.id = OLD.env_id AND e.archived_at < now() - interval '30 days') THEN
         RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege', MESSAGE = 'deploys go only with an environment archived 30 days ago', TABLE = 'deploys';
       END IF;
       RETURN OLD;
     END $fn$;
     REVOKE ALL ON FUNCTION public.deploys_delete_archived_only() FROM PUBLIC;
     CREATE TRIGGER deploys_delete_archived_only BEFORE DELETE ON public.deploys FOR EACH ROW
       EXECUTE FUNCTION public.deploys_delete_archived_only();
     GRANT DELETE ON public.deploys TO dozor_app;`,

    `${outboxFunction(OUTBOX_BODY)}
     CREATE INDEX outbox_finished_idx ON public.outbox (created_at, org_id, id) WHERE status <> 'pending';`,
  ],
  down: [
    `DROP INDEX public.outbox_finished_idx;
     ${outboxFunction(OUTBOX_BODY_0003_92)}`,

    `REVOKE DELETE ON public.deploys FROM dozor_app;
     DROP TRIGGER deploys_delete_archived_only ON public.deploys;
     DROP FUNCTION public.deploys_delete_archived_only();`,

    `REVOKE SELECT (${AUDIT_READ}), DELETE ON public.audit_log FROM dozor_system;
     DROP TRIGGER audit_log_delete_expired_only ON public.audit_log;
     DROP FUNCTION public.audit_log_delete_expired_only();`,

    `${TOKENS.map(
      (t) => `REVOKE SELECT (${t.read}), DELETE ON public.${t.table} FROM dozor_system;
     DROP INDEX public.${t.table}_ended_idx;
     DROP TRIGGER ${t.table}_delete_ended_only ON public.${t.table};`,
    ).join('\n     ')}
     DROP FUNCTION public.token_delete_ended_only();`,
  ],
});
