'use strict';
// The personal notification settings of a member in one company that are not a rule per severity (T-416, found during T-392). Today one:
//   notify_recovery  M5 «Recovery — когда сервис поднялся» (contracts me UserRulesBody `recovery`): whether a recovery message reaches the
//                    member through their personal contacts when they were among the people paged. Company channels of the recovery
//                    routes are not affected. NO ROW means "never chose": the API answers its default and the worker applies its policy
//                    recoveryWithoutChoice (an open product question, notifier/core/params.ts); the row is written by the first PUT that
//                    carries `recovery`.
// One row per membership (PRIMARY KEY (org_id, user_id), FOREIGN KEY to memberships like user_rules): the row belongs to the company (the
// notifier reads those of every paged member) and goes with the membership. Written by the API only (PUT /me/notification-rules, with
// INSERT ... ON CONFLICT DO UPDATE after FOR KEY SHARE on the membership), read by the API and the notifier of the worker (dozor_app).
// No DELETE grant: nothing deletes a row but the cascade of its membership (run by the database, not by dozor_app), like incident_pages.
// Old code on the new schema works unchanged (nothing before T-416 reads or writes the table). Deploy order: this migration BEFORE both the
// API and the worker. Either of them on the old schema fails with 42P01: the new API on every GET and PUT of /me/notification-rules (it
// reads the switch), the new worker on EVERY incident fan-out (loadPeople joins the table), so no page would go out.
// Rollback: the API and the worker of before first, then down; down drops the stored choices.
const { NOW, migration, rls, tenantPolicy } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    `CREATE TABLE public.user_notification_settings (
       org_id uuid NOT NULL,
       user_id uuid NOT NULL,
       notify_recovery boolean NOT NULL,
       updated_at ${NOW},
       CONSTRAINT user_notification_settings_pkey PRIMARY KEY (org_id, user_id),
       CONSTRAINT user_notification_settings_member_fkey FOREIGN KEY (org_id, user_id) REFERENCES public.memberships (org_id, user_id) ON DELETE CASCADE
     );
     CREATE TRIGGER user_notification_settings_touch BEFORE UPDATE ON public.user_notification_settings
       FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('user_notification_settings')}
     ${tenantPolicy('user_notification_settings')}
     GRANT SELECT, INSERT (org_id, user_id, notify_recovery), UPDATE (notify_recovery) ON public.user_notification_settings TO dozor_app;`,
  ],
  down: ['DROP TABLE public.user_notification_settings;'],
});
