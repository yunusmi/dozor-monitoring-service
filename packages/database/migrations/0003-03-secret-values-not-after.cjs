'use strict';
// The earliest end of validity of a `ca_cert` value (T-169): the API reads it when it saves the value, so that a list of secrets shows the
// expiry of a CA without decrypting it. NULL: not a CA value, or a CA value saved before this column (the migration has no key to read it;
// the API fills it on the first list that meets it, see apps/api/src/modules/secrets/README.md). That write must not look like a rotation:
// the touch trigger moves updated_at only when the envelope is written. The partial index serves the warning before a CA expires
// (BUSINESS_LOGIC 8): the values that expire before a date, without the rows of other types.
const { TIME, migration } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    `ALTER TABLE public.secret_values ADD COLUMN not_after ${TIME};
     CREATE INDEX secret_values_not_after_idx ON public.secret_values (not_after) WHERE not_after IS NOT NULL;
     DROP TRIGGER secret_values_touch ON public.secret_values;
     CREATE TRIGGER secret_values_touch BEFORE UPDATE OF value_enc ON public.secret_values
       FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     GRANT INSERT (not_after), UPDATE (not_after) ON public.secret_values TO dozor_app;`,
  ],
  down: [
    `REVOKE INSERT (not_after), UPDATE (not_after) ON public.secret_values FROM dozor_app;
     DROP TRIGGER secret_values_touch ON public.secret_values;
     CREATE TRIGGER secret_values_touch BEFORE UPDATE ON public.secret_values FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     DROP INDEX public.secret_values_not_after_idx;
     ALTER TABLE public.secret_values DROP COLUMN not_after;`,
  ],
});
