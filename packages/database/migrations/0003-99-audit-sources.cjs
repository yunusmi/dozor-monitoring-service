'use strict';
// Audit sources of Q-62 answer 5 (T-152): `telegram` (a button of a Telegram message), `push` (an action of a push notification) and
// `system` (a job of the worker) next to web, ios, android and api, in audit_log and account_audit_log. The lists are literal: an applied
// migration never changes, src/models/core/values.ts AUDIT_SOURCES is compared with the catalog by the integration tests.
//
// Deploy order: the migration first, then the code that writes the new values (the API of T-152, later the worker). The code of before
// writes only the old values, which both checks still accept. ALTER TABLE validates the new check over the table (both are append only
// and only grow): a short ACCESS EXCLUSIVE lock and a scan, no rewrite.
//
// ROLLBACK ORDER: first the code, then this migration. down never rewrites nor deletes audit entries: when an entry already carries one of
// the new sources it refuses and says how many, and the owner decides (the entries stay true as they are).
const { migration, refuse, withoutForce } = require('../config/migration.cjs');

const OLD = "'web', 'ios', 'android', 'api'";
const NEW = `${OLD}, 'telegram', 'push', 'system'`;

const replace = (list) =>
  `ALTER TABLE public.audit_log DROP CONSTRAINT audit_log_source_check,
     ADD CONSTRAINT audit_log_source_check CHECK (source IN (${list}));
   ALTER TABLE public.account_audit_log DROP CONSTRAINT account_audit_log_source_check,
     ADD CONSTRAINT account_audit_log_source_check CHECK (source IN (${list}));`;

module.exports = migration(__filename, {
  up: [replace(NEW)],
  down: [
    // The owner reads every row: FORCE row level security would otherwise make the count an error (row_security off).
    (q) =>
      withoutForce(q, ['audit_log', 'account_audit_log'], async (run) => {
        const [rows] = await run(
          `SELECT (SELECT count(*) FROM public.audit_log WHERE source NOT IN (${OLD}))::int
                + (SELECT count(*) FROM public.account_audit_log WHERE source NOT IN (${OLD}))::int AS n`,
        );
        const newer = rows[0].n;
        if (newer > 0) {
          throw refuse(
            `${String(newer)} audit entr(y/ies) carry the source telegram, push or system; this migration does not rewrite or delete the ` +
              'audit. The owner decides what to do with them, then runs the rollback again',
          );
        }
      }),
    replace(OLD),
  ],
});
