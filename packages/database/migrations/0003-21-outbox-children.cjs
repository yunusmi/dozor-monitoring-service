'use strict';
// The children of a fan-out (T-221, found during T-052): before it writes, the notifier reads the keys of the deliveries a parent row already
// has (apps/worker/src/notifier/core/fanout.ts writeChildren:
//   WHERE org_id = $1 AND id > $2 AND payload->>'source' = 'delivery' AND payload->>'parent' = $3).
// Without an index that is a scan of the company's outbox for every message. The index is partial: only delivery rows, the predicate is the
// literal of the query, so the planner matches it. Plain CREATE INDEX inside the transaction of the frame: it blocks writes to the outbox
// while it builds. The outbox keeps final rows and has no retention yet, so on a large outbox run it in a quiet window.
const { migration } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    `CREATE INDEX outbox_children_idx ON public.outbox (org_id, (payload->>'parent'), id) WHERE payload->>'source' = 'delivery';`,
  ],
  down: [`DROP INDEX public.outbox_children_idx;`],
});
