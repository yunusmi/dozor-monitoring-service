'use strict';
// Indexes of the service history reads (T-349, found during the T-342 review). GET /services/{id}/history (apps/api/src/modules/services/
// history.ts) reads sources that no index bounded; the deleted checks of the audit log get theirs in 0004-08. The app reads under row level
// security, where only a leakproof condition may be an index condition: uuid, text and timestamptz comparisons are, the jsonb operators -> and
// ->> and the array operators @> and && are not (pg_proc.proleakproof). So each index is keyed by the leakproof part of the WHERE and ordered
// as the ORDER BY, and a page is the first `limit + 1` matching entries of one range of the index, never a sort of the company's rows:
// - maintenanceRows: `org_id = $1 AND $2::uuid = ANY (service_ids) AND starts_at >= $3 AND starts_at < $4 ORDER BY starts_at DESC, id DESC`.
//   `scalar = ANY (array column)` cannot use a GIN index (only `@>`, `<@`, `&&` and `=` of whole arrays can), and `service_ids @> ARRAY[$2]`
//   could not either under RLS (arraycontains is not leakproof). So service_ids is filtered on the windows of the company in the window,
//   newest first, until the page is full; no GIN index.
// - incidentRows: `org_id = $1 AND root_service_id = $2 AND env_id = ANY ($3) AND started_at >= $4 AND started_at < $5 ORDER BY started_at
//   DESC, id DESC`. The environments are filtered on the incidents of the service (a key with env_id could not keep the order).
//
// DEPLOY NOTE (no CONCURRENTLY): a migration runs in ONE transaction (config/migration.cjs, README "Migrations"), where CREATE INDEX
// CONCURRENTLY is impossible. Each build reads its whole table and holds SHARE on it until the commit: reads go on, writes wait. No
// transaction of the API or the worker writes both tables, so the two locks cannot close a cycle with one (the audit log, which the incident
// actions of the API write after the incident, is left to 0004-08 for exactly that reason). incidents comes last: the incident engine of the
// worker and the incident actions of the API (ack, resolve, snooze) wait for its build only. Writes of the API in a scope wait at most its
// lock_timeout (30 s, apps/api/src/app/config.ts) and then fail with 55P03; incidents is small next to the results, so the build is short,
// still run it in a quiet window. The migration's own lock wait over 10 s (55P03), for example behind a long transaction of the engine, fails
// it with nothing changed: run it again.
// No code depends on it: the API of T-342 works without these indexes (slower), so the order of deploy does not matter.
// Rollback: down drops them (ACCESS EXCLUSIVE for a moment each, until its commit); the history reads become walks of the company again.
const { migration } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    'CREATE INDEX maintenance_windows_starts_idx ON public.maintenance_windows (org_id, starts_at DESC, id DESC);',
    'CREATE INDEX incidents_root_service_idx ON public.incidents (org_id, root_service_id, started_at DESC, id DESC);',
  ],
  down: [
    `DROP INDEX public.incidents_root_service_idx;
     DROP INDEX public.maintenance_windows_starts_idx;`,
  ],
});
