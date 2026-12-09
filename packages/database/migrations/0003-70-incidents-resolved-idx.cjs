'use strict';
// The last resolved incident of a check in an environment (T-256, found during T-222): the incident engine reads max(closed_round_at) of
// the resolved check incidents of (org_id, root_check_id, env_id) at every round of a check (apps/worker/src/incidents/store.ts). Without this
// index it walks all incidents of the check, resolved ones pile up. The partial index holds only the resolved check incidents, and the
// max() is the last entry of the matching range. incidents is a plain table; a migration runs in one transaction, so no CONCURRENTLY:
// the index is built under a short lock, the table is small next to the results.
const { migration } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    `CREATE INDEX incidents_check_resolved_idx ON public.incidents (org_id, root_check_id, env_id, closed_round_at)
       WHERE kind = 'check' AND status = 'resolved';`,
  ],
  down: ['DROP INDEX public.incidents_check_resolved_idx;'],
});
