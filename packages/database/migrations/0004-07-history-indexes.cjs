'use strict';
// Indexes of the service history reads (T-349, found during the T-342 review). GET /services/{id}/history (apps/api/src/modules/services/
// history.ts) reads three sources that no index bounded. The app reads under row level security, where only a leakproof condition may be an
// index condition: uuid, text and timestamptz comparisons are, the jsonb operators -> and ->> and the array operators @> and && are not
// (pg_proc.proleakproof). So each index below is keyed by the leakproof part of the WHERE and ordered as the ORDER BY, and a page is the first
// `limit + 1` matching entries of one range of the index, never a sort of every row of the company:
// - maintenanceRows: `org_id = $1 AND $2::uuid = ANY (service_ids) AND starts_at >= $3 AND starts_at < $4 ORDER BY starts_at DESC, id DESC`.
//   `scalar = ANY (array column)` cannot use a GIN index (only `@>`, `<@`, `&&` and `=` of whole arrays can), and `service_ids @> ARRAY[$2]`
//   could not either under RLS (arraycontains is not leakproof). So service_ids is filtered on the windows of the company in the window,
//   newest first, until the page is full; no GIN index.
// - incidentRows: `org_id = $1 AND root_service_id = $2 AND env_id = ANY ($3) AND started_at >= $4 AND started_at < $5 ORDER BY started_at
//   DESC, id DESC`. The environments are filtered on the incidents of the service (a key with env_id could not keep the order).
// - checkChanges, the deleted checks: `org_id = $1 AND object_type = 'check' AND at >= $2 AND diff->'before'->>'service_id' = $3 AND
//   diff->'after' IS NULL AND jsonb_typeof(diff->'before') = 'object' AND object_id IS NOT NULL ORDER BY at ASC, id ASC`. A partial index of
//   the deletion entries of checks in the order of the statement: it walks the checks the company deleted since `from` (not every entry
//   of the audit log) and stops at the limit. The predicate repeats the statement literally (the planner proves it from the WHERE), its
//   cheap column test first: the build reads the diff only of the entries of checks. The service of the snapshot is NOT a key (->> is not
//   leakproof; tried: as dozor_app such a key is filtered row by row anyway, only a role without RLS searches by it).
//
// DEPLOY NOTE (no CONCURRENTLY): a migration runs in ONE transaction (config/migration.cjs, README "Migrations"), where CREATE INDEX
// CONCURRENTLY is impossible. Each build reads its whole table and holds SHARE on it until the commit: reads go on, writes wait. The locks
// add up in the order below, so the table whose writers matter most comes last: maintenance_windows (rare writes) waits for all three builds,
// audit_log (every audited change of the API) for its own and the incidents build, incidents (the incident engine of the worker) for its own
// only. The audit_log build is the long one (a full scan of the audit log, the diff read for the entries of checks only). Run it in a quiet
// window. A lock wait over 10 s (55P03), for example behind a long transaction of the engine, fails it with nothing changed: run it again.
// No code depends on it: the API of T-342 works without these indexes (slower), so the order of deploy does not matter.
// Rollback: down drops them (ACCESS EXCLUSIVE for a moment each, until its commit); the history reads become walks of the company again.
const { migration } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    'CREATE INDEX maintenance_windows_starts_idx ON public.maintenance_windows (org_id, starts_at DESC, id DESC);',
    `CREATE INDEX audit_log_check_deleted_idx ON public.audit_log (org_id, at, id)
       WHERE object_type = 'check' AND diff->'after' IS NULL AND jsonb_typeof(diff->'before') = 'object' AND object_id IS NOT NULL;`,
    'CREATE INDEX incidents_root_service_idx ON public.incidents (org_id, root_service_id, started_at DESC, id DESC);',
  ],
  down: [
    `DROP INDEX public.incidents_root_service_idx;
     DROP INDEX public.audit_log_check_deleted_idx;
     DROP INDEX public.maintenance_windows_starts_idx;`,
  ],
});
