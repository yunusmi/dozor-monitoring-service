'use strict';
// A single calendar per company, across all schedules. Real, half-open instants survive changes to a schedule's time zone.
// The member FK drops absences on departure: a later rejoin is a new membership. The API serialises edits on the company row.
// Deploy before the API and worker. Roll them back first: down discards the calendar, so back up before rollback.
const { TIME, migration, rls, tenantPolicy } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    `CREATE TABLE public.oncall_vacations (
       org_id uuid NOT NULL CONSTRAINT oncall_vacations_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE,
       id uuid NOT NULL,
       user_id uuid NOT NULL,
       starts_at ${TIME} NOT NULL,
       ends_at ${TIME} NOT NULL,
       CONSTRAINT oncall_vacations_pkey PRIMARY KEY (org_id, id),
       CONSTRAINT oncall_vacations_member_fkey FOREIGN KEY (org_id, user_id)
         REFERENCES public.memberships (org_id, user_id) ON DELETE CASCADE,
       CONSTRAINT oncall_vacations_range_check CHECK (
         starts_at >= '1970-01-01 00:00:00+00' AND ends_at < '10000-01-01 00:00:00+00' AND
         ends_at > starts_at AND ends_at - starts_at <= interval '731 days')
     );
     CREATE INDEX oncall_vacations_member_idx ON public.oncall_vacations (org_id, user_id, ends_at);
     CREATE INDEX oncall_vacations_range_idx ON public.oncall_vacations (org_id, ends_at, starts_at);
     ${rls('oncall_vacations')}
     ${tenantPolicy('oncall_vacations')}
     GRANT SELECT, INSERT (org_id, id, user_id, starts_at, ends_at), UPDATE (user_id, starts_at, ends_at), DELETE
       ON public.oncall_vacations TO dozor_app;`,
  ],
  down: ['DROP TABLE public.oncall_vacations;'],
});
