'use strict';
// The notify poll without the realtime rows (T-346, found during the T-310 review). Since T-287 the notify poll (apps/worker/src/notifier/core/
// rows.ts POLL_SQL) says `WHERE status = 'pending' AND kind <> 'realtime'` literally and the realtime relay claims its rows through
// outbox_realtime_pending_idx (0003-92). outbox_pending_idx still held every pending row, so the poll walked over pending realtime rows (up to
// 60 s of them, 14 to 43 million a day at 10k checks) and filtered them out. This migration rebuilds it with the literal predicate of the poll,
// so the planner matches it, on the same key (coalesce(next_retry_at, due_at, created_at)), under the same name. down restores the index of
// 0002-04 exactly. The API reader of pending notify rows (telegram problems, `kind = 'notify'`) is not affected.
//
// DEPLOY ORDER: ONLY AFTER THE WORKER OF T-287 RUNS ON EVERY INSTANCE. A worker of before T-287 polls without `kind <> 'realtime'`: its poll
// cannot use the narrowed index and becomes a sequential scan of the whole outbox every round (correct, but slow: the outbox has no retention
// yet). Rollback: this down first (the worker of T-287 runs on both forms of the index), then the code of before T-287.
//
// DEPLOY NOTE (no CONCURRENTLY): a migration runs in ONE transaction (config/migration.cjs, README "Migrations"), where CREATE INDEX
// CONCURRENTLY is impossible. So the new index is built under a temporary name, then the old one is dropped and the new one takes its name.
// The build holds SHARE on the outbox: reads go on, writes (new notifications, delivery results, realtime rows of every check result) wait
// until the commit. The DROP then takes ACCESS EXCLUSIVE until the commit, right after it. Run it in a quiet window, as 0003-21 and 0003-92.
// A lock wait over 10 s (55P03) or a deadlock with a relay transaction that locked rows before the build and updates them after it (40P01)
// fails the migration with nothing changed (or rolls the relay transaction back, its rows are pending again): run it again later.
// A leftover index under a temporary name makes the migration fail (42P07) instead of being reused.
const { migration } = require('../config/migration.cjs');

const KEY = 'public.outbox (coalesce(next_retry_at, due_at, created_at))';

module.exports = migration(__filename, {
  up: [
    `CREATE INDEX outbox_pending_narrow_idx ON ${KEY} WHERE status = 'pending' AND kind <> 'realtime';
     DROP INDEX public.outbox_pending_idx;
     ALTER INDEX public.outbox_pending_narrow_idx RENAME TO outbox_pending_idx;`,
  ],
  down: [
    `CREATE INDEX outbox_pending_wide_idx ON ${KEY} WHERE status = 'pending';
     DROP INDEX public.outbox_pending_idx;
     ALTER INDEX public.outbox_pending_wide_idx RENAME TO outbox_pending_idx;`,
  ],
});
