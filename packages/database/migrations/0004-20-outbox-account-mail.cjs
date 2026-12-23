'use strict';
// Outbox kinds `ownership_email` and `telegram_moved_email` (T-427, found during T-420 and T-371; owner answers Q-135 and Q-136): letters
// about an account, sent by the notifier like every other mail (apps/worker/src/notifier/account), so a mail server that is down for a
// while delays the letter instead of losing it.
//   - ownership_email: one row per letter of an ownership transfer (the former and the new owner), written by the API in the transaction
//     of the transfer (apps/api/src/modules/orgs/ownership-mail.ts, T-420). Payload exactly
//     `{v: 1, recipient: previous_owner|new_owner, previousOwnerId, newOwnerId, locale: ru|en}`; the two ids differ (no transfer to
//     oneself). The company is the org_id of the row.
//   - telegram_moved_email: the letter to an account whose Telegram was linked to another Dozor account (T-425 writes it). Payload exactly
//     `{v: 1, userId, locale: ru|en}`: no Telegram id, no address, no other account.
// outbox_ownership_check and outbox_telegram_moved_check hold exactly these keys, so no address, name or Telegram id can be put into a row:
// the worker reads the addresses, the names and the company name when it sends. Each part is coalesced: a missing key gives NULL, and a
// CHECK that is NULL passes. Every other kind is unchanged.
//
// DEPLOY ORDER: this migration, then the worker of T-427 on every instance, then the API (T-420 for ownership_email, T-425 for
// telegram_moved_email). A worker of before T-427 fails a row of either kind at once as unreadable (the letter is lost). The old API
// writes no such rows.
// DEPLOY NOTE: ALTER TABLE validates the new checks over the whole outbox under its ACCESS EXCLUSIVE lock (no notification and no delivery
// result is written meanwhile). The outbox has no retention yet: on a large production outbox, run it in a quiet window (as 0004-03).
// ROLLBACK ORDER: first the API (it stops writing the rows), then the worker, then this down. down DELETES every row of both kinds: outbox
// rows are transient, a pending one is a notice that has not left yet (it is lost: the transfer or the new link stays, only the letter
// about it is not sent), a final one is a record of a delivery that is no longer needed. No other kind is touched.
const { migration, withoutForce } = require('../config/migration.cjs');

const KINDS = "'notify', 'webhook', 'status_email', 'realtime', 'invite_email'";
const UUID = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const LOCALE = `payload->'locale' IN ('"ru"'::jsonb, '"en"'::jsonb)`;
const id = (key) => `coalesce(jsonb_typeof(payload->'${key}') = 'string' AND payload->>'${key}' ~ '${UUID}', false)`;

module.exports = migration(__filename, {
  up: [
    `ALTER TABLE public.outbox DROP CONSTRAINT outbox_kind_check,
       ADD CONSTRAINT outbox_kind_check CHECK (kind IN (${KINDS}, 'ownership_email', 'telegram_moved_email')),
       ADD CONSTRAINT outbox_ownership_check CHECK (kind <> 'ownership_email' OR (
         coalesce(payload - ARRAY['v', 'recipient', 'previousOwnerId', 'newOwnerId', 'locale'] = '{}'::jsonb, false)
         AND coalesce(payload->'v' = '1'::jsonb, false)
         AND coalesce(payload->'recipient' IN ('"previous_owner"'::jsonb, '"new_owner"'::jsonb), false)
         AND ${id('previousOwnerId')}
         AND ${id('newOwnerId')}
         AND coalesce(payload->>'previousOwnerId' <> payload->>'newOwnerId', false)
         AND coalesce(${LOCALE}, false))),
       ADD CONSTRAINT outbox_telegram_moved_check CHECK (kind <> 'telegram_moved_email' OR (
         coalesce(payload - ARRAY['v', 'userId', 'locale'] = '{}'::jsonb, false)
         AND coalesce(payload->'v' = '1'::jsonb, false)
         AND ${id('userId')}
         AND coalesce(${LOCALE}, false)));`,
  ],
  down: [
    (q) => withoutForce(q, ['outbox'], (run) => run(`DELETE FROM public.outbox WHERE kind IN ('ownership_email', 'telegram_moved_email')`)),
    `ALTER TABLE public.outbox DROP CONSTRAINT outbox_telegram_moved_check, DROP CONSTRAINT outbox_ownership_check, DROP CONSTRAINT outbox_kind_check,
       ADD CONSTRAINT outbox_kind_check CHECK (kind IN (${KINDS}));`,
  ],
});
