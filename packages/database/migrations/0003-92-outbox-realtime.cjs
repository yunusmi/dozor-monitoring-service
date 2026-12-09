'use strict';
// Outbox kind `realtime` (T-310, for T-287): an event for the open sockets, written in the transaction of the change that causes it and
// published by the relay; it is never delivered to a person. Payload `{v: 1, event: <WsServerEvent of packages/contracts/src/ws>, env_id?}`;
// outbox_realtime_check holds that frame (the version, an event object, env_id a string, null or absent), the relay still validates the event.
// Each part is coalesced: a missing key gives NULL, and a CHECK that is NULL passes. Every existing kind is unchanged.
//
// Volume: at 10k checks 14 to 43 million realtime rows a day. So the relay (dozor_system) claims them apart, by
// outbox_realtime_pending_idx (created_at, id) WHERE pending AND realtime, and DELETES a row once it is published instead of marking it sent.
// dozor_system bypasses row level security, so a policy cannot narrow that DELETE: the trigger outbox_delete_realtime_only (only for rows
// that are not realtime) refuses (42501) a DELETE by dozor_system. The owner (migrations, and the cascade of a deleted company, which runs as
// the owner of the table) is not limited.
//
// Deploy order: the worker of before T-287 keeps working on this schema (outbox_pending_idx is unchanged, it never writes realtime rows).
// FOLLOW-UP after the worker of T-287 is deployed, in a migration of its own: narrow outbox_pending_idx to `AND kind <> 'realtime'`, so the
// notify poll (which then says `kind <> 'realtime'` literally) never walks over pending realtime rows.
// DEPLOY NOTE: ALTER TABLE validates both checks over the whole outbox and the new index is built inside the transaction of the migration
// (the frame), under the ACCESS EXCLUSIVE lock of the ALTER: no notification and no delivery result is written meanwhile. The outbox keeps its
// final rows and has no retention yet: on a large production outbox, run this migration in a quiet window (as 0003-21).
const { migration, withoutForce } = require('../config/migration.cjs');

const KINDS = "'notify', 'webhook', 'status_email'";

module.exports = migration(__filename, {
  up: [
    `ALTER TABLE public.outbox DROP CONSTRAINT outbox_kind_check,
       ADD CONSTRAINT outbox_kind_check CHECK (kind IN (${KINDS}, 'realtime')),
       ADD CONSTRAINT outbox_realtime_check CHECK (kind <> 'realtime' OR (coalesce(payload->'v' = '1'::jsonb, false)
         AND coalesce(jsonb_typeof(payload->'event'), '') = 'object' AND coalesce(jsonb_typeof(payload->'env_id'), 'null') IN ('string', 'null')));
     CREATE INDEX outbox_realtime_pending_idx ON public.outbox (created_at, id) WHERE status = 'pending' AND kind = 'realtime';
     CREATE FUNCTION public.outbox_delete_realtime_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     BEGIN
       IF current_user = 'dozor_system' AND OLD.kind <> 'realtime' THEN
         RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege', MESSAGE = 'the relay deletes realtime rows only', TABLE = 'outbox';
       END IF;
       RETURN OLD;
     END $fn$;
     REVOKE ALL ON FUNCTION public.outbox_delete_realtime_only() FROM PUBLIC;
     CREATE TRIGGER outbox_delete_realtime_only BEFORE DELETE ON public.outbox FOR EACH ROW WHEN (OLD.kind <> 'realtime')
       EXECUTE FUNCTION public.outbox_delete_realtime_only();
     GRANT DELETE ON public.outbox TO dozor_system;`,
  ],
  // ROLLBACK ORDER: first the code (the worker of T-287 writes and deletes realtime rows), then this migration. down deletes the realtime rows
  // first, like every down drops the data of what it takes back: they only refresh open screens, and the code of before cannot publish them.
  // No other kind is touched.
  down: [
    (q) => withoutForce(q, ['outbox'], (run) => run(`DELETE FROM public.outbox WHERE kind = 'realtime'`)),
    `REVOKE DELETE ON public.outbox FROM dozor_system;
     DROP TRIGGER outbox_delete_realtime_only ON public.outbox;
     DROP FUNCTION public.outbox_delete_realtime_only();
     DROP INDEX public.outbox_realtime_pending_idx;
     ALTER TABLE public.outbox DROP CONSTRAINT outbox_realtime_check, DROP CONSTRAINT outbox_kind_check,
       ADD CONSTRAINT outbox_kind_check CHECK (kind IN (${KINDS}));`,
  ],
});
