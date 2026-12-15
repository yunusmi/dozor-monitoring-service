'use strict';
// The index of the alerts of an analytics period (T-186, found during T-153). The only read of incident_alerts by time is `alerts` of
// apps/api/src/modules/analytics/store.ts (GET /analytics and GET /analytics/records):
// `FROM incident_alerts AS a JOIN incidents AS i ON i.org_id = a.org_id AND i.id = a.incident_id
//  WHERE a.org_id = $1 AND a.first_at >= $2 AND a.first_at < $3 [AND i.env_id = ANY ($5)] AND NOT EXISTS (archived environment of i)
//  ORDER BY a.first_at, a.incident_id, a.check_id LIMIT $4`.
// Until now only the primary key (org_id, incident_id, check_id) served it: a walk of every alert the company ever had, then a sort. The
// task named (org_id, first_at); the key here is that plus the rest of the ORDER BY, (org_id, first_at, incident_id, check_id): the period
// is one range of the index, in the order of the statement, and the index holds every column of incident_alerts the statement reads, so
// the scan can be index-only. Whether the planner keeps that order (a nested loop over the incidents) or hashes the alerts of the period
// and sorts them is its choice by cost; on 40000 alerts it hashed the 3000 of 30 days and sorted them (the T-186 test). The app reads under
// row level security, where only a leakproof condition may be an index condition: uuid = and the timestamptz comparisons are
// (pg_proc.proleakproof). The environments are conditions on incidents and are filtered there.
//
// DEPLOY NOTE (no CONCURRENTLY): a migration runs in ONE transaction (config/migration.cjs, README "Migrations"), where CREATE INDEX
// CONCURRENTLY is impossible. The build reads the whole of incident_alerts and holds SHARE on it until the commit: reads go on, writes wait.
// The writers are the incident engine of the worker (the result and agent result writers, the heartbeat and deadline sweeps; the API
// writes no alert) and a deletion of a company or an incident, which cascades to it (no code deletes either today). An engine write waits at most the 10 s of its scope
// (statement_timeout, 57014), then its job is deferred with backoff and tried again (jobs/consumer.ts, 5 attempts, then the dead-letter
// queue): a build longer than that loses results. While the migration itself waits for SHARE, new writers queue behind it as well.
// incident_alerts has one row per check of an incident, small next to the results, so the build is short; still run it in a quiet window.
// The migration takes no lock of another table (it names incident_alerts only), and before the build it holds only its advisory lock and its
// row of migration_marks, which no transaction of the API or the worker takes: no lock-order cycle with an app transaction is possible
// (the cycle of T-349 r1 needed two tables in one migration). Its own lock wait over 10 s (55P03), behind a long transaction of the engine,
// fails it with nothing changed: run it again.
// No code depends on it: the analytics work without this index (slower), so the order of deploy does not matter.
// Rollback: down drops it (ACCESS EXCLUSIVE on incident_alerts for a moment, until its commit); the analytics walk the company's alerts again.
const { migration } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: ['CREATE INDEX incident_alerts_first_at_idx ON public.incident_alerts (org_id, first_at, incident_id, check_id);'],
  down: ['DROP INDEX public.incident_alerts_first_at_idx;'],
});
