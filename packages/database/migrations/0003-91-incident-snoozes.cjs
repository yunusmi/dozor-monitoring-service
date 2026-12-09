'use strict';
// Snooze of an incident by one person (T-310; API.md `POST /incidents/{id}/snooze {minutes}`, Q-40: a snooze mutes the non-critical
// notifications of that person). One row per person and incident: a new snooze replaces `until` (INSERT ... ON CONFLICT DO UPDATE SET
// until = EXCLUDED.until); a row with `until <= now()` means "not snoozed", DELETE ends a snooze early.
// The person is a member of the company (FOREIGN KEY to memberships like ack_tokens and user_rules, not to users): a member who leaves takes
// the snoozes along, and no row names a person outside the company. The index serves that cascade.
const { NOW, TIME, migration, rls, tenantPolicy } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    `CREATE TABLE public.incident_snoozes (
       org_id uuid NOT NULL CONSTRAINT incident_snoozes_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE,
       incident_id uuid NOT NULL,
       user_id uuid NOT NULL,
       until ${TIME} NOT NULL,
       created_at ${NOW},
       CONSTRAINT incident_snoozes_pkey PRIMARY KEY (org_id, incident_id, user_id),
       CONSTRAINT incident_snoozes_incident_fkey FOREIGN KEY (org_id, incident_id) REFERENCES public.incidents (org_id, id) ON DELETE CASCADE,
       CONSTRAINT incident_snoozes_user_fkey FOREIGN KEY (org_id, user_id) REFERENCES public.memberships (org_id, user_id) ON DELETE CASCADE
     );
     CREATE INDEX incident_snoozes_user_idx ON public.incident_snoozes (org_id, user_id);
     ${rls('incident_snoozes')}
     ${tenantPolicy('incident_snoozes')}
     GRANT SELECT, INSERT (org_id, incident_id, user_id, until), UPDATE (until), DELETE ON public.incident_snoozes TO dozor_app;`,
  ],
  down: ['DROP TABLE public.incident_snoozes;'],
});
