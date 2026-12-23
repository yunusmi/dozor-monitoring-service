'use strict';
// An override created later is newer (T-275, found during the T-060 review). Of two overlapping overrides the one created later wins (Q-44,
// 0002-02), and both readers order by created_at DESC, id (apps/api oncall store, apps/worker escalation resolver). The default was the
// time of the TRANSACTION (now()): a writer that began first but waited on the schedule lock (FOR NO KEY UPDATE on the schedules row,
// apps/api oncall store) stamped its override with the instant it began, EARLIER than the override of the writer it waited for, so the
// override made later lost. The default is now the time of the statement's clock (clock_timestamp()): an override inserted after the
// lock is taken is stamped after the commit of the writer it waited for.
// The column stays timestamptz(3) and the value is cut to the millisecond as before: two writers whose lock handover and insert fall in
// the same millisecond get the same created_at, and the id decides between them (as for any tie).
// Only the default changes: no row is rewritten or scanned, the type, the grants (nobody may write created_at: the default is the only
// writer) and the policy stay. Old code on the new schema is unchanged (it never names created_at in an insert).
// DEPLOY ORDER: any (no code depends on it). ROLLBACK: down restores the default of 0002-02; rows written meanwhile keep their stamps.
const { migration } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [`ALTER TABLE public.schedule_overrides ALTER COLUMN created_at SET DEFAULT date_trunc('milliseconds', clock_timestamp());`],
  down: [`ALTER TABLE public.schedule_overrides ALTER COLUMN created_at SET DEFAULT date_trunc('milliseconds', now());`],
});
