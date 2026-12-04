'use strict';
// "Possibly caused by deploy X" (T-080, T-154): one note per incident and deploy. The API and the engine check for an existing note before
// they insert, but two transactions that run at once both see none; this index makes the second one fail instead of adding a duplicate.
// Notes written by people have no deployId and are not in the index. Rows that already repeat a deploy (written by such a race before this
// index) are reduced to the first one; the owner may delete them (dozor_app cannot: the table is append only for the app).
const { migration, withoutForce } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    (q) =>
      withoutForce(q, ['incident_events'], async (run) => {
        await run(
          `DELETE FROM public.incident_events AS e USING public.incident_events AS first
            WHERE e.type = 'note' AND first.type = 'note' AND e.org_id = first.org_id AND e.incident_id = first.incident_id
              AND e.data->>'deployId' IS NOT NULL AND e.data->>'deployId' = first.data->>'deployId'
              AND (e.at, e.id) > (first.at, first.id)`,
        );
      }),
    `CREATE UNIQUE INDEX incident_events_deploy_note_key ON public.incident_events (org_id, incident_id, (data->>'deployId'))
       WHERE type = 'note' AND data->>'deployId' IS NOT NULL;`,
  ],
  down: ['DROP INDEX public.incident_events_deploy_note_key;'],
});
