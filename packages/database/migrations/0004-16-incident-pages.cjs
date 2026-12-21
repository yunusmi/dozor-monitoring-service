'use strict';
// Who was paged about an incident (T-380; API.md `GET /analytics -> oncall_load[]`, README I2 «нагрузка на дежурных»). One row per person
// and page: the notifier's fan-out (apps/worker notifier/core pages.ts) writes it in the same transaction as the deliveries of an incident
// message, for every member it planned a personal delivery for, with INSERT ... ON CONFLICT DO NOTHING on the key, so a fan-out that runs
// again (a retry, a redelivered claim, a second worker) never writes a page twice.
//   message_id   the outbox row of the message that was fanned out (a page); the key is (org_id, message_id, user_id)
//   at           when the person's phone rings: the earliest due time of their deliveries of that page (quiet hours move it)
// Ids and a time only: no channel, no address, no text. The rows go with their incident and their company, and with the membership of the
// person (FOREIGN KEY to memberships like ack_tokens and incident_snoozes): a member who leaves takes their pages along, so no row names a
// person outside the company. There is no other retention: the incidents and the outbox keep their rows too.
// The API reads the rows of a period (GET /analytics oncall_load, GET /analytics/records pages): the index (org_id, at) serves it.
// Old code on the new schema works unchanged (nothing before T-380 reads or writes the table). Deploy order: this migration, then the
// worker (its fan-out writes the table, in a savepoint: on the old schema the record fails with 42P01, is logged as
// notifier.page_record_failed and the people are paged all the same, only those pages are not recorded) and the API. Rollback: the worker and the API of before first, then down; down drops the recorded pages.
const { TIME, migration, rls, tenantPolicy } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    `CREATE TABLE public.incident_pages (
       org_id uuid NOT NULL CONSTRAINT incident_pages_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE,
       message_id bigint NOT NULL CONSTRAINT incident_pages_message_check CHECK (message_id >= 1),
       user_id uuid NOT NULL,
       incident_id uuid NOT NULL,
       at ${TIME} NOT NULL,
       CONSTRAINT incident_pages_pkey PRIMARY KEY (org_id, message_id, user_id),
       CONSTRAINT incident_pages_incident_fkey FOREIGN KEY (org_id, incident_id) REFERENCES public.incidents (org_id, id) ON DELETE CASCADE,
       CONSTRAINT incident_pages_user_fkey FOREIGN KEY (org_id, user_id) REFERENCES public.memberships (org_id, user_id) ON DELETE CASCADE
     );
     CREATE INDEX incident_pages_at_idx ON public.incident_pages (org_id, at);
     CREATE INDEX incident_pages_incident_idx ON public.incident_pages (org_id, incident_id);
     CREATE INDEX incident_pages_user_idx ON public.incident_pages (org_id, user_id);
     ${rls('incident_pages')}
     ${tenantPolicy('incident_pages')}
     GRANT SELECT, INSERT (org_id, message_id, user_id, incident_id, at) ON public.incident_pages TO dozor_app;`,
  ],
  down: ['DROP TABLE public.incident_pages;'],
});
