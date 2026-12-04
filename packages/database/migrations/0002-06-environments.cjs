'use strict';
// Archived environments (Q-65): deleting an environment archives it at once (hidden, its checks stop, its open incidents are resolved),
// it can be restored within 30 days, then the janitor deletes what belongs to it. The API and the worker skip an archived environment in
// every list and run; the database only keeps the time, an index for the janitor and the column for the scheduler.
const { TIME, migration } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    `ALTER TABLE public.environments ADD COLUMN archived_at ${TIME};
     CREATE INDEX environments_archived_at_idx ON public.environments (archived_at) WHERE archived_at IS NOT NULL;
     GRANT UPDATE (archived_at) ON public.environments TO dozor_app;
     GRANT SELECT (archived_at) ON public.environments TO dozor_system;`,
  ],
  down: [
    `REVOKE SELECT (archived_at) ON public.environments FROM dozor_system;
     REVOKE UPDATE (archived_at) ON public.environments FROM dozor_app;
     DROP INDEX public.environments_archived_at_idx;
     ALTER TABLE public.environments DROP COLUMN archived_at;`,
  ],
});
