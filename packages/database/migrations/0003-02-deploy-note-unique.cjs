'use strict';
// "Possibly caused by deploy X" (T-080, T-154): one note per incident and deploy. The API and the engine check for an existing note before
// they insert, but two transactions that run at once both see none; this index makes the second one fail instead of adding a duplicate.
// Notes written by people have no deployId and are not in the index. A migration never deletes the timeline of an incident: when notes
// already repeat a deploy (written by such a race before this index) it refuses and says how many, and the owner decides what to do.
const { migration, refuse, withoutForce } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    (q) =>
      withoutForce(q, ['incident_events'], async (run) => {
        const [rows] = await run(
          `SELECT count(*)::int AS n FROM (
             SELECT 1 FROM public.incident_events WHERE type = 'note' AND data->>'deployId' IS NOT NULL
              GROUP BY org_id, incident_id, data->>'deployId' HAVING count(*) > 1
           ) AS repeated`,
        );
        const repeated = rows[0].n;
        if (repeated > 0) {
          throw refuse(
            `${String(repeated)} incident(s) have more than one note for the same deploy; this migration does not delete incident events. ` +
              'The owner decides which notes to keep (the first one by at, id), then runs the migration again',
          );
        }
      }),
    `CREATE UNIQUE INDEX incident_events_deploy_note_key ON public.incident_events (org_id, incident_id, (data->>'deployId'))
       WHERE type = 'note' AND data->>'deployId' IS NOT NULL;`,
  ],
  down: ['DROP INDEX public.incident_events_deploy_note_key;'],
});
