'use strict';
// Lasting links of status page subscriber mail (T-270, found during T-090). The confirm and unsubscribe links were HMACs under
// STATUS_LINK_KEYS (format v1, not stored), so taking a key out of the list broke every unsubscribe link it had signed. Links of format
// v2 (apps/api/src/modules/public/links.ts) are checked against SHA-256 hashes stored here instead, never against a key:
//   subscribers.confirm_hash        the hash of the newest confirmation link of the subscriber, written by the subscribe request and
//                                   cleared by a stop; confirm_issued_at is its issue time (the expiry is the API's); both or neither.
//   unsubscribe_links               the hashes of the subscriber's unsubscribe links, one row each: one per key of STATUS_LINK_KEYS that
//                                   made a mail to the subscriber (the link is an HMAC of the ids, the same in every mail under one
//                                   key), written by the API and the worker in the transaction before the mail is sent; the app keeps
//                                   the newest 8 per subscriber. Rows go with the subscriber (and so with the page and the company).
// Only hashes: a token is never stored. Every bytea is a 32-byte *_hash (the rule of the catalog), so the hashes of one subscriber are
// rows of a table of their own and not a list in one column. The app gets UPDATE of the two subscriber columns (rows are inserted
// without them, as before) and SELECT, INSERT, DELETE on unsubscribe_links; RLS by company as on every tenant table.
// No backfill: the hash of a v2 unsubscribe link is written before the first mail that carries it. Links of mails sent before (v1) are
// still checked with STATUS_LINK_KEYS by the API, by the slug of their path, as long as the key that signed them stays listed.
//
// DEPLOY NOTE: the two subscriber columns are nullable without a default (no row is written), but the new CHECKs read the whole of
// subscribers under ACCESS EXCLUSIVE until the commit. Readers and writers of subscribers wait meanwhile: the public subscribe, confirm
// and unsubscribe routes and the worker's status mail fan-out and sends. Its own lock wait over 10 s (55P03) fails it with nothing
// changed: run it again. The new table is empty.
// Deploy order: this migration, then the API, then the worker. Both load the Subscriber model of @dozor/database, which names the new
// columns: a new build on the old schema fails every read of a subscriber with 42703. The API before the worker, because only the new
// API reads v2 links, and the new worker mails only v2 links. While the API is rolled out, a v2 link issued by a new instance and opened
// on an old one answers token_invalid (the person opens it again after the rollout). The code of before works on the new schema: it never
// names the columns or the table, and its v1 links stay valid.
// Rollback: the worker, then the API of before, then down. down drops the hashes: every v2 link sent meanwhile stops working (confirm
// and unsubscribe answer token_invalid in the API of before); v1 links keep working while their key is listed.
const { NOW, migration, rls, tenantPolicy } = require('../config/migration.cjs');

module.exports = migration(__filename, {
  up: [
    `ALTER TABLE public.subscribers
       ADD COLUMN confirm_hash bytea CONSTRAINT subscribers_confirm_hash_check CHECK (octet_length(confirm_hash) = 32),
       ADD COLUMN confirm_issued_at timestamptz(3),
       ADD CONSTRAINT subscribers_confirm_issued_check CHECK ((confirm_hash IS NULL) = (confirm_issued_at IS NULL));
     GRANT UPDATE (confirm_hash, confirm_issued_at) ON public.subscribers TO dozor_app;`,
    `CREATE TABLE public.unsubscribe_links (
       org_id uuid NOT NULL,
       subscriber_id uuid NOT NULL,
       link_hash bytea NOT NULL CONSTRAINT unsubscribe_links_link_hash_check CHECK (octet_length(link_hash) = 32),
       created_at ${NOW},
       CONSTRAINT unsubscribe_links_pkey PRIMARY KEY (org_id, subscriber_id, link_hash),
       CONSTRAINT unsubscribe_links_subscriber_fkey FOREIGN KEY (org_id, subscriber_id) REFERENCES public.subscribers (org_id, id) ON DELETE CASCADE
     );
     ${rls('unsubscribe_links')}
     ${tenantPolicy('unsubscribe_links')}
     GRANT SELECT, INSERT (org_id, subscriber_id, link_hash), DELETE ON public.unsubscribe_links TO dozor_app;`,
  ],
  down: [
    `DROP TABLE public.unsubscribe_links;`,
    `REVOKE UPDATE (confirm_hash, confirm_issued_at) ON public.subscribers FROM dozor_app;
     ALTER TABLE public.subscribers DROP CONSTRAINT subscribers_confirm_issued_check, DROP COLUMN confirm_issued_at, DROP COLUMN confirm_hash;`,
  ],
});
