'use strict';
// The index of the signals of a heartbeat job by event (T-192, found during T-171). Every read of heartbeat_runs asks for one row of one
// event of one check, the newest or the first after a time:
//  - SNAPSHOT_SQL of apps/worker/src/checks/heartbeat/sweep.ts: the newest ping, start, finish and fail since the creation of the check,
//    and the first start of the run in progress (`r.event = 'start' AND r.at >= greatest(newest end + 1 ms, creation) ORDER BY r.at LIMIT 1`);
//  - PRUNE_HEARTBEAT_RUNS_SQL of apps/worker/src/jobs/janitor/statements.ts: the same newest signals and open start once per check, and
//    per candidate end signal whether a newer one of its event exists.
// Until now only heartbeat_runs_check_idx (org_id, check_id, at DESC) served them: a walk back from the newest signal of the check until
// one of the event turned up, so a rare event (a fail, or the first start of a run after thousands of starts of a start-only job) read the
// whole log of the check on every evaluation. With (org_id, check_id, event, at DESC) each of them is one descent of the index (an
// index-only scan once the visibility map is set). heartbeat_runs_check_idx stays: the janitor walks a check's old signals of every event
// in the order of time along it. The app reads under row level security, where only a leakproof condition may be an index condition:
// uuid =, text = (also = ANY) and the timestamptz comparisons are (pg_proc.proleakproof); the bounds the statements compare `at` with are
// built from parameters with greatest() and +, never with coalesce() or a sub-select in the bound (a node the planner takes for leaky,
// which demoted the bound of the first start to a filter, T-192).
//
// DEPLOY NOTE (no CONCURRENTLY): a migration runs in ONE transaction (config/migration.cjs, README "Migrations"), where CREATE INDEX
// CONCURRENTLY is impossible. The build reads the whole of heartbeat_runs and holds SHARE on it until the commit: reads go on (the sweep
// only reads), writes wait. The writers are the signals of the API (apps/api/src/modules/heartbeat/signals.ts, one insert per request of a
// job), the janitor's prune of the worker, and the deletion of a check or a company, which cascades to it. A write of the API in a scope
// waits at most its 30 s (statement and lock timeout, apps/api/src/app/config.ts) and then FAILS with 55P03: a job that signals while the
// build runs longer than that gets an error answer and its signal is lost unless it sends it again; a check deletion fails the same way. The
// janitor's step fails after its 20 s scope and is taken again at the next tick. heartbeat_runs holds 30 days of signals (Q-120 interim),
// small next to the results, so the build is short; still run it in a quiet window and measure it on a copy first.
// The migration takes no lock of another table (it names heartbeat_runs only), and before the build it holds only its advisory lock and its
// row of migration_marks, which no transaction of the API or the worker takes: no lock-order cycle with an app transaction is possible (a
// check deletion locks checks first and waits for heartbeat_runs; the migration never waits for checks). Its own lock wait over 10 s
// (55P03), behind a long transaction that wrote signals, fails it with nothing changed: run it again.
// No code depends on it: the sweep and the janitor work without this index (slower), so the order of deploy does not matter.
// Rollback: down drops it (ACCESS EXCLUSIVE on heartbeat_runs for a moment, until its commit); the lookups walk the log of a check again.
const { migration } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: ['CREATE INDEX heartbeat_runs_event_idx ON public.heartbeat_runs (org_id, check_id, event, at DESC);'],
  down: ['DROP INDEX public.heartbeat_runs_event_idx;'],
});
