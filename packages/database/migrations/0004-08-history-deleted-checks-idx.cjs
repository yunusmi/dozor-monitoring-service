'use strict';
// The deleted checks of a service history (T-349, found during the T-342 review; the other history indexes are 0004-07). checkChanges of
// apps/api/src/modules/services/history.ts finds the checks a service lost since the window began by their deletion entries:
// `org_id = $1 AND object_type = 'check' AND at >= $2 AND diff->'before'->>'service_id' = $3 AND diff->'after' IS NULL
//  AND jsonb_typeof(diff->'before') = 'object' AND object_id IS NOT NULL ORDER BY at ASC, id ASC LIMIT $4`.
// A partial index of the deletion entries of checks in the order of the statement: it walks the checks the company deleted since `from`
// (not every entry of the audit log) and stops at the limit. The predicate repeats the statement literally (the planner proves it from the
// WHERE), its cheap column test first: the build reads the diff only of the entries of checks. The service of the snapshot is NOT a key: the
// app reads under row level security, where only a leakproof condition may be an index condition, and ->> is not (tried: as dozor_app such
// a key is filtered row by row anyway, only a role without RLS searches by it).
//
// DEPLOY NOTE (no CONCURRENTLY, its own migration): a migration runs in ONE transaction (config/migration.cjs, README "Migrations"), where
// CREATE INDEX CONCURRENTLY is impossible. The build reads the whole audit log (the long one of T-349) and holds SHARE on audit_log until the
// commit: reads go on, every audited change waits. This migration takes no other lock of a table, so it cannot deadlock with a transaction
// that writes another table first and the audit log after it (the incident actions of the API do: incidents, then audit_log); in one
// transaction with 0004-07 it would, and lose the build to 40P01. Writes of the API in a scope wait at most its lock_timeout (30 s,
// apps/api/src/app/config.ts) and then FAIL with 55P03: every audited mutation of the API (incident ack and resolve, check and service
// changes, ...) fails while the build runs longer than that. Run it in a quiet window; measure the build on a copy of the audit log first.
// The migration's own lock wait over 10 s (55P03), behind a long audited transaction, fails it with nothing changed: run it again.
// No code depends on it: the API of T-342 works without this index (slower), so the order of deploy does not matter.
// Rollback: down drops it (ACCESS EXCLUSIVE for a moment, until its commit); the deleted checks are found by walking the company's entries again.
const { migration } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    `CREATE INDEX audit_log_check_deleted_idx ON public.audit_log (org_id, at, id)
       WHERE object_type = 'check' AND diff->'after' IS NULL AND jsonb_typeof(diff->'before') = 'object' AND object_id IS NOT NULL;`,
  ],
  down: ['DROP INDEX public.audit_log_check_deleted_idx;'],
});
