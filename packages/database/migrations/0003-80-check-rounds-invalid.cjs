'use strict';
// A round the engine could not judge (T-220): core named an invalid input and the round was closed with the verdict it had (or blind).
// The mark tells the next round of the check whether the check was already invalid, so the admins are paged once when a check turns
// invalid and not on every interval. Written in the statement that stores the verdict; a valid round keeps the default, which re-arms
// the page. check_rounds is a plain table (not a hypertable): a constant default is a catalog change only (PostgreSQL 11+), no rewrite.
const { migration } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    `ALTER TABLE public.check_rounds ADD COLUMN invalid boolean NOT NULL DEFAULT false;
     GRANT INSERT (invalid), UPDATE (invalid) ON public.check_rounds TO dozor_app;`,
  ],
  down: [
    `REVOKE INSERT (invalid), UPDATE (invalid) ON public.check_rounds FROM dozor_app;
     ALTER TABLE public.check_rounds DROP COLUMN invalid;`,
  ],
});
