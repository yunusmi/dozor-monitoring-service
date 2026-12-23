'use strict';
// Retention grants of the janitor (T-329, split from T-058; Q-62 item 3, Q-65). The worker's janitor (apps/worker/src/jobs/janitor) gets
// exactly the rights its bounded DELETEs need, each guarded in the database itself, because dozor_system bypasses row level security and
// no policy can narrow what it deletes:
//  1. Ended account tokens (sessions, refresh_tokens, password_reset_tokens, pairing_codes, email_codes; Q-62: kept 90 days after they
//     ended). dozor_system: SELECT of the key and the columns that say when the row ended, and DELETE. Trigger <table>_delete_ended_only
//     refuses (42501) dozor_system a row that did not end at least 90 days ago (expired, revoked, used or consumed). A refresh token ends
//     by its expiry or its revocation only: a used (rotated) token stays until then, because its reuse ends the session
//     (apps/api/src/modules/auth/sessions.ts, security review of T-329). An index on the time the row ended (least of those columns) lets
//     the janitor find them oldest first across accounts without reading the table.
//  2. Deploys of an environment archived more than 30 days ago (Q-65). dozor_app: DELETE, the janitor in the scope of the company.
//     Trigger deploys_delete_archived_only refuses dozor_app (the API role too) a deploy whose environment is not archived more than 30 days
//     ago, read under the company's row level security. Cascades of a deleted service, environment or company run as the owner of the
//     table and are not limited.
//  3. The audit log (Q-62: 365 days). dozor_system: SELECT of org_id, id, at, action, object_type, object_id (never the actor, the diff
//     or the environment), and DELETE. Trigger audit_log_delete_expired_only refuses dozor_system an entry younger than 365 days, and the
//     newest entry per object_id of object_type service_dep and action agents.trafficDep (T-401: the only memory that a removed traffic
//     suggestion must not come back). The janitor walks one company at a time along audit_log_at_idx (no new index).
// The outbox is not touched: finished rows (alerts, mails, webhooks) are kept forever (Q-141); dozor_system still deletes realtime rows
// only (0003-92, unchanged).
// The audit source `system` (Q-62 item 5) exists since 0003-99; the janitor's own audit rows need nothing new here.
//
// Lock order (security review of T-329): the API writes a deploy and then its audit row, and an incident's outbox row and then its audit
// row (the hazard of 0004-08), so audit_log is taken LAST in up, and deploys before audit_log in down; the token tables come in the order
// the API locks them (a session before its refresh tokens, a password reset before the email codes).
// DEPLOY NOTE: the account token indexes are built inside the one transaction of the migration (the frame), and SHARE on sessions,
// refresh_tokens, password_reset_tokens, pairing_codes and email_codes is held until it commits, not only while an index builds: sign-ins,
// refreshes and the last_seen updates of every request wait meanwhile, and fail with 55P03 once they waited the lock timeout of the app
// (30 s). Run it in a quiet window, like 0003-21.
// Deploy order: this migration, then the worker of T-329. The API is unchanged; the worker of before T-329 does not use the grants.
// Rollback order: the reverse of the deploy, the worker of before T-329 first, then this down (should the down run while a T-329 worker
// still runs, its new steps fail on 42501 and are logged; nothing else breaks). Nothing to undo in the data: what was deleted had ended,
// and the down takes back only rights, triggers, functions and indexes.
const { migration } = require('../config/migration.cjs');

/** The account token tables: what the janitor reads, and when a row ended (trigger, index, statements). */
const TOKENS = [
  { table: 'sessions', read: 'id, expires_at, revoked_at', ended: ['expires_at', 'revoked_at'] },
  { table: 'refresh_tokens', read: 'id, expires_at, revoked_at', ended: ['expires_at', 'revoked_at'] },
  { table: 'password_reset_tokens', read: 'id, expires_at, used_at', ended: ['expires_at', 'used_at'] },
  { table: 'pairing_codes', read: 'id, expires_at, used_at', ended: ['expires_at', 'used_at'] },
  { table: 'email_codes', read: 'id, expires_at, consumed_at', ended: ['expires_at', 'consumed_at'] },
];
const ended = (columns, prefix = '') => `least(${columns.map((c) => `${prefix}${c}`).join(', ')})`;
const AUDIT_READ = 'org_id, id, action, object_type, object_id, at';

module.exports = migration(__filename, {
  up: [
    `CREATE FUNCTION public.token_delete_ended_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     BEGIN
       IF current_user = 'dozor_system' THEN
         RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege', MESSAGE = 'the janitor deletes rows that ended 90 days ago only', TABLE = TG_TABLE_NAME;
       END IF;
       RETURN OLD;
     END $fn$;
     REVOKE ALL ON FUNCTION public.token_delete_ended_only() FROM PUBLIC;
     ${TOKENS.map(
       (t) => `CREATE TRIGGER ${t.table}_delete_ended_only BEFORE DELETE ON public.${t.table} FOR EACH ROW
       WHEN (${ended(t.ended, 'OLD.')} >= now() - interval '90 days') EXECUTE FUNCTION public.token_delete_ended_only();
     CREATE INDEX ${t.table}_ended_idx ON public.${t.table} ((${ended(t.ended)}));
     GRANT SELECT (${t.read}), DELETE ON public.${t.table} TO dozor_system;`,
     ).join('\n     ')}`,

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

    // Last: see the lock order above.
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
  ],
  down: [
    // deploys before audit_log, like the API (see the lock order above)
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
