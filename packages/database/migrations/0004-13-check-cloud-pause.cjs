'use strict';
// The pause of the cloud runs of a check (T-353, owner answers Q-06 (a) and Q-123). When the confirmation of a domain ends (a look of
// the domains screen or of a status page finds the proof gone, or the worker's re-verification releases it), the cloud checks of the
// hosts it covered that are over the limits of unconfirmed domains (BUSINESS_LOGIC 12) stop running from the cloud; their agent
// locations keep running. A confirmation that covers every host of such a check again resumes it, so does a save of the check that the
// limits allow.
//   checks.cloud_paused_reason   why the cloud runs are paused, null while they run; 'domain_revoked' only (core CLOUD_PAUSE_REASONS)
//   checks.cloud_paused_at       since when; both or neither
// The app (the API and the worker's sweep, both dozor_app) gets UPDATE of the two columns; rows are inserted without them (a new check
// runs). The scheduler (dozor_system) reads the reason to publish no cloud job of a paused check; SELECT of the two is the table grant of
// 0001-03 for dozor_app.
//
// DEPLOY NOTE: the two columns are nullable without a default (no row is written), but the new CHECKs read the whole of checks under
// ACCESS EXCLUSIVE until the commit. Readers and writers of checks wait meanwhile: the API's check, service and environment routes, the
// agents' config.sync, the scheduler's claims and the result writers of the worker. Its own lock wait over 10 s (55P03) fails it with
// nothing changed: run it again.
// Deploy order: this migration, then the API and the worker (both load the Check model of @dozor/database, which names the new columns:
// a new build on the old schema fails every read of a check with 42703; the new scheduler selects the reason). The code of before works
// on the new schema: it never names the columns, so it runs a paused check as before (no check is paused until the new code runs).
// Rollback: the API and the worker of before first, then down. down drops the pauses: every paused check runs from the cloud again (as
// before T-353); the audit entries `checks.cloud_paused` / `checks.cloud_resumed` stay.
const { migration } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    `ALTER TABLE public.checks
       ADD COLUMN cloud_paused_reason text CONSTRAINT checks_cloud_paused_reason_check CHECK (cloud_paused_reason IN ('domain_revoked')),
       ADD COLUMN cloud_paused_at timestamptz(3),
       ADD CONSTRAINT checks_cloud_paused_check CHECK ((cloud_paused_reason IS NULL) = (cloud_paused_at IS NULL));
     GRANT UPDATE (cloud_paused_reason, cloud_paused_at) ON public.checks TO dozor_app;
     GRANT SELECT (cloud_paused_reason) ON public.checks TO dozor_system;`,
  ],
  down: [
    `REVOKE SELECT (cloud_paused_reason) ON public.checks FROM dozor_system;
     REVOKE UPDATE (cloud_paused_reason, cloud_paused_at) ON public.checks FROM dozor_app;
     ALTER TABLE public.checks DROP CONSTRAINT checks_cloud_paused_check, DROP COLUMN cloud_paused_at, DROP COLUMN cloud_paused_reason;`,
  ],
});
