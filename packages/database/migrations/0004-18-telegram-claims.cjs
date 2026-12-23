'use strict';
// A Telegram account belongs to the Dozor account that linked it last (T-371, owner answer to the T-302 question, 2026-12-20). When B
// opens a /start link with a Telegram account A had linked, the telegram contact of A must go, or A's personal pages and buttons keep
// reaching a Telegram B holds. The pattern of device_claims (0004-02): user_contacts is a row of an account (policy `self`), so the
// /start of B cannot reach the row of A; the right is a policy as narrow as the case:
//   - the API puts the Telegram id into telegram_claims, a row of the caller, in the transaction of the /start;
//   - while that row exists, the caller reads and deletes the telegram contacts of exactly that id (claim_read, claim_delete), whoever
//     holds them; never an e-mail or push contact, never another Telegram id;
//   - the API deletes its claim before the transaction ends, so telegram_claims is empty outside a /start (a Telegram id is personal data:
//     it never stays there).
// The primary key is the id alone: two links of the same Telegram account by different accounts wait for each other (the last one wins,
// two accounts never keep it by a race). Telegram ids are positive integers below 2^53 (the API refuses anything else).
// A partial index on user_contacts (value) of the telegram rows serves the DELETE by id (the unique key starts with user_id).
// DEPLOY NOTE: the index is built inside the transaction of the migration and blocks writes to user_contacts while it builds (a small
// table). Old code on the new schema works unchanged (it never writes telegram_claims); the new API code needs this migration first.
// ROLLBACK ORDER: revert the API first, then run this down (the API of T-371 fails every Telegram link without telegram_claims).
const { USER, migration, policy, rls } = require('../config/migration.cjs');

const CLAIMED = `user_contacts.type = 'telegram' AND EXISTS (SELECT 1 FROM public.telegram_claims c WHERE c.user_id = ${USER} AND c.telegram_id = user_contacts.value)`;

module.exports = migration(__filename, {
  up: [
    `CREATE TABLE public.telegram_claims (
       user_id uuid NOT NULL CONSTRAINT telegram_claims_user_fkey REFERENCES public.users (id) ON DELETE CASCADE,
       telegram_id text NOT NULL CONSTRAINT telegram_claims_telegram_id_check CHECK (telegram_id ~ '^[1-9][0-9]{0,15}$'),
       CONSTRAINT telegram_claims_pkey PRIMARY KEY (telegram_id)
     );
     ${rls('telegram_claims')}
     ${policy('telegram_claims', 'self', 'ALL', `user_id = ${USER}`, `user_id = ${USER}`)}
     GRANT SELECT, INSERT (user_id, telegram_id), DELETE ON public.telegram_claims TO dozor_app;`,
    `CREATE INDEX user_contacts_telegram_value_idx ON public.user_contacts (value) WHERE type = 'telegram';
     ${policy('user_contacts', 'claim_read', 'SELECT', CLAIMED)}
     ${policy('user_contacts', 'claim_delete', 'DELETE', CLAIMED)}`,
  ],
  down: [
    `DROP POLICY claim_delete ON public.user_contacts;
     DROP POLICY claim_read ON public.user_contacts;
     DROP INDEX public.user_contacts_telegram_value_idx;
     DROP TABLE public.telegram_claims;`,
  ],
});
