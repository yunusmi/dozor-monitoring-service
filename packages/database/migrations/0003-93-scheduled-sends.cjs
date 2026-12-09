'use strict';
// Once-only sends across workers (T-310): the daily digest, the shift reminder and the SLO burn alert. A sender inserts the row and its
// outbox row in one transaction: `INSERT ... ON CONFLICT DO NOTHING RETURNING`; no row returned means another worker already sent it.
// Keys: digest `2026-12-09` (local date of the company), shift reminder `<shift id or schedule:layer:start>`, SLO burn
// `<slo id>:<window>:<bucket start>`. The row is never changed; DELETE is for the retention that comes later (it will want an index on
// created_at then).
const { NOW, migration, rls, tenantPolicy } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    `CREATE TABLE public.scheduled_sends (
       org_id uuid NOT NULL CONSTRAINT scheduled_sends_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE,
       kind text NOT NULL CONSTRAINT scheduled_sends_kind_check CHECK (kind IN ('digest', 'shift_reminder', 'slo_burn')),
       key text NOT NULL CONSTRAINT scheduled_sends_key_check CHECK (length(key) BETWEEN 1 AND 200),
       created_at ${NOW},
       CONSTRAINT scheduled_sends_pkey PRIMARY KEY (org_id, kind, key)
     );
     ${rls('scheduled_sends')}
     ${tenantPolicy('scheduled_sends')}
     GRANT SELECT, INSERT (org_id, kind, key), DELETE ON public.scheduled_sends TO dozor_app;`,
  ],
  down: ['DROP TABLE public.scheduled_sends;'],
});
