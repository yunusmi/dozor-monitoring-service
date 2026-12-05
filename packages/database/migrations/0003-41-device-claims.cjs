'use strict';
// A push token belongs to the account that registered it last (T-314, found during the T-103 review). When A signs out on a phone and B
// signs in, B registers the same token; the row of A must go, or the worker keeps sending A's pages to a phone B holds.
// devices is a row of an account (policy `self`), so the request of B cannot reach the row of A. No function with the rights of its owner (the catalog
// refuses them, and FORCE row level security filters the owner as well); instead the right is a policy, as narrow as the case:
//   - the API puts the SHA-256 of the token into device_claims, a row of the caller, in the transaction of the registration;
//   - while that row exists, the caller reads and deletes the devices rows of exactly that token (claim_read, claim_delete), whoever holds them;
//   - the API deletes its claim before the transaction ends, so device_claims is empty outside a registration.
// The primary key is the hash alone: a second registration of the same token waits for the first one to end (the last one wins, two
// accounts never keep the same token by a race). The hash, not the token: a btree key of up to 4096 bytes would not fit a page.
// A hash index on devices.push_token serves the DELETE by token (a btree would refuse a token longer than about 2.7 kB).
// last_seen_at joins the INSERT grant: a new row takes it from the request clock, like the update (T-305 review).
// DEPLOY NOTE: the index is built inside the transaction of the migration and blocks writes to devices while it builds (a small table).
// Old code on the new schema works unchanged (it never writes device_claims); the new API code needs this migration first.
const { USER, migration, policy, rls } = require('../config/migration.cjs');

const CLAIMED = `EXISTS (SELECT 1 FROM public.device_claims c WHERE c.user_id = ${USER} AND c.token_hash = sha256(convert_to(devices.push_token, 'UTF8')))`;

module.exports = migration(__filename, {
  up: [
    `CREATE TABLE public.device_claims (
       user_id uuid NOT NULL CONSTRAINT device_claims_user_fkey REFERENCES public.users (id) ON DELETE CASCADE,
       token_hash bytea NOT NULL CONSTRAINT device_claims_token_hash_check CHECK (octet_length(token_hash) = 32),
       CONSTRAINT device_claims_pkey PRIMARY KEY (token_hash)
     );
     ${rls('device_claims')}
     ${policy('device_claims', 'self', 'ALL', `user_id = ${USER}`, `user_id = ${USER}`)}
     GRANT SELECT, INSERT (user_id, token_hash), DELETE ON public.device_claims TO dozor_app;`,
    `CREATE INDEX devices_push_token_idx ON public.devices USING hash (push_token);
     ${policy('devices', 'claim_read', 'SELECT', CLAIMED)}
     ${policy('devices', 'claim_delete', 'DELETE', CLAIMED)}
     GRANT INSERT (last_seen_at) ON public.devices TO dozor_app;`,
  ],
  down: [
    `REVOKE INSERT (last_seen_at) ON public.devices FROM dozor_app;
     DROP POLICY claim_delete ON public.devices;
     DROP POLICY claim_read ON public.devices;
     DROP INDEX public.devices_push_token_idx;
     DROP TABLE public.device_claims;`,
  ],
});
