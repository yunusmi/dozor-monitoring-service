'use strict';
// Audit sources of Q-62 answer 5 (T-152): `telegram` (a button of a Telegram message), `push` (an action of a push notification) and
// `system` (a job of the worker) next to web, ios, android and api, in audit_log and account_audit_log. The lists are literal: an applied
// migration never changes, src/models/core/values.ts AUDIT_SOURCES is compared with the catalog by the integration tests.
//
// Deploy order: the migration first, then the code that writes the new values (the API of T-152, later the worker). The code of before
// writes only the old values, which both checks still accept. ALTER TABLE validates the new check over the table (both are append only
// and only grow): a short ACCESS EXCLUSIVE lock and a scan, no rewrite.
//
// ROLLBACK ORDER: first the code, then this migration. down never rewrites nor deletes audit entries, and never fails because of them: a
// table that already holds an entry with a new source gets the old check NOT VALID (enforced for every new row, the entries written
// meanwhile stay true as they are; a later up validates the new check again). A table without such entries gets it exactly as before.
const { migration, withoutForce } = require('../config/migration.cjs');

const OLD = "'web', 'ios', 'android', 'api'";
const NEW = `${OLD}, 'telegram', 'push', 'system'`;
const TABLES = ['audit_log', 'account_audit_log'];

const replace = (table, list, notValid) =>
  `ALTER TABLE public.${table} DROP CONSTRAINT ${table}_source_check,
     ADD CONSTRAINT ${table}_source_check CHECK (source IN (${list}))${notValid ? ' NOT VALID' : ''};`;

module.exports = migration(__filename, {
  up: [TABLES.map((table) => replace(table, NEW, false)).join('\n   ')],
  down: [
    // The owner reads every row: FORCE row level security would otherwise make the count an error (row_security off).
    (q) =>
      withoutForce(q, TABLES, async (run) => {
        for (const table of TABLES) {
          const [rows] = await run(`SELECT EXISTS (SELECT 1 FROM public.${table} WHERE source NOT IN (${OLD})) AS newer`);
          await run(replace(table, OLD, rows[0].newer === true));
        }
      }),
  ],
});
