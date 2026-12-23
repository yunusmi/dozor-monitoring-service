'use strict';
// Incident events of the engine carry the engine clock (T-196, found during the T-050 review). The incident engine of the worker (result
// writer, round sweep, escalation timer, agent sweep; apps/worker/src/incidents/store.ts) decides at its own instant `now` and writes it
// into the incident row (started_at, acked_at, resolved_at, last_step_at, ...); until now its events took `at` from the column default,
// the time of the database, so one incident's row and timeline stood on two clocks. dozor_app may now insert `at` of incident_events, and
// the engine writes the `at` of each event draft (core IncidentEventDraft.at), the same instant as the row.
// Only a column right is added: the column, its default (the time of the database), the policy and every other grant stay. Writers that
// do not name `at` (the API, the janitor, the notifier's notes and status page entries) keep the default and are unchanged. dozor_system
// has no right on the table and gets none (the engine runs in the tenant scope, dozor_app with app.org_id).
// A GRANT neither rewrites nor scans the table; nothing in the data changes.
// Old code on the new schema works unchanged (it never names `at`). Deploy order: this migration, then the worker of T-196 (on the old
// schema its event inserts fail with 42501 and the decision rolls back). Rollback: the worker of before first, then down.
const { migration } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: ['GRANT INSERT (at) ON public.incident_events TO dozor_app;'],
  down: ['REVOKE INSERT (at) ON public.incident_events FROM dozor_app;'],
});
