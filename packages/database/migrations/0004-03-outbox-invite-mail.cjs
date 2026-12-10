'use strict';
// Outbox kind `invite_email` (T-251, found during T-158): the letter of an invite goes through the outbox, so a letter the mail server
// refused for a while is retried by the notifier like every other mail. The API writes the row in the transaction that creates or resends
// the invite (apps/api/src/modules/orgs/invite-delivery.ts); the worker sends it (apps/worker/src/notifier/invite).
// Payload `{v: 1, inviteId, locale, token}`, nothing else: outbox_invite_check holds exactly these four keys, so no address, name or link
// can be put into the row. `token` is the base64 of the @dozor/crypto envelope (purpose invite-token, bound to the company and the invite)
// of the invite token: the database keeps the token only encrypted and its hash, as before. The address, the company name and the expiry
// are read by the worker when it sends, and the decrypted token is checked against invites.token_hash, so a revoked, replaced, resent or
// accepted invite gets no letter. Each part is coalesced: a missing key gives NULL, and a CHECK that is NULL passes. Every other kind is
// unchanged.
//
// DEPLOY ORDER: this migration, then the worker of T-251 on every instance, then the API of T-251. A worker of before T-251 fails an
// invite_email row at once as unreadable (the letter is lost; the admin resends). The old API writes no such rows.
// DEPLOY NOTE: ALTER TABLE validates both checks over the whole outbox under its ACCESS EXCLUSIVE lock (no notification and no delivery
// result is written meanwhile). The outbox has no retention yet: on a large production outbox, run it in a quiet window (as 0003-92).
// ROLLBACK ORDER: first the API (it stops writing the rows), then the worker, then this down. down deletes the invite_email rows: outbox rows
// are transient, a pending one is a letter that has not left yet (the admin sends the invite again, a new link), a final one is a record of
// a delivery that is no longer needed. No other kind is touched.
const { migration, withoutForce } = require('../config/migration.cjs');

const KINDS = "'notify', 'webhook', 'status_email', 'realtime'";
const UUID = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
// The envelope of a token of 56 characters with a key id of at most 32 characters is at most 118 bytes, 160 characters of base64.
const BASE64 = '^[A-Za-z0-9+/]{1,254}={0,2}$';

module.exports = migration(__filename, {
  up: [
    `ALTER TABLE public.outbox DROP CONSTRAINT outbox_kind_check,
       ADD CONSTRAINT outbox_kind_check CHECK (kind IN (${KINDS}, 'invite_email')),
       ADD CONSTRAINT outbox_invite_check CHECK (kind <> 'invite_email' OR (coalesce(payload - ARRAY['v', 'inviteId', 'locale', 'token'] = '{}'::jsonb, false)
         AND coalesce(payload->'v' = '1'::jsonb, false)
         AND coalesce(jsonb_typeof(payload->'inviteId') = 'string' AND payload->>'inviteId' ~ '${UUID}', false)
         AND coalesce(payload->'locale' IN ('"ru"'::jsonb, '"en"'::jsonb), false)
         AND coalesce(jsonb_typeof(payload->'token') = 'string' AND payload->>'token' ~ '${BASE64}', false)));`,
  ],
  down: [
    (q) => withoutForce(q, ['outbox'], (run) => run(`DELETE FROM public.outbox WHERE kind = 'invite_email'`)),
    `ALTER TABLE public.outbox DROP CONSTRAINT outbox_invite_check, DROP CONSTRAINT outbox_kind_check,
       ADD CONSTRAINT outbox_kind_check CHECK (kind IN (${KINDS}));`,
  ],
});
