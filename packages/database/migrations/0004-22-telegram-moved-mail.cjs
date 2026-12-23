'use strict';
// The letter to an account whose Telegram was linked to another Dozor account (T-425, owner answer Q-136; outbox kind and sender of
// T-427, migration 0004-20). The /start of the linking account runs in its ACCOUNT scope (app.user_id, no app.org_id), where the policy
// `tenant` of the outbox (org_id = app.org_id) lets nothing in. This policy lets that scope write exactly one kind of row, and only for
// an account that loses the Telegram id this very transaction holds the claim of (telegram_claims, 0004-18):
//   - kind telegram_moved_email, and only without app.org_id (the account scope; a tenant scope keeps its own policy);
//   - org_id is a company of the CALLER (memberships, policy own_read): the outbox is per company, and the letter needs none of the
//     company (the worker reads only the recipient's account, apps/worker/src/notifier/account); the oldest company of the caller is
//     taken by the API; a caller without a company writes no letter (decision of T-425);
//   - payload->>'userId' is an account other than the caller that holds a telegram contact of an id the caller holds the claim of
//     (user_contacts, policy claim_read). The API writes the row BEFORE it deletes that contact (link.ts), in the same transaction, so
//     nobody can mail an account that never held the Telegram account being linked, nor mail anybody outside a /start.
// The payload itself is pinned by outbox_telegram_moved_check (0004-20): {v: 1, userId, locale}, no Telegram id, no other account.
// Policies of memberships or users that read user_contacts are impossible (user_contacts.member_read reads memberships: 42P17, infinite
// recursion, on every read of both tables); this policy is on the outbox, which no other policy reads, so there is no cycle.
// ROW LOCKS: the row references orgs through outbox_org_fkey, whose check takes KEY SHARE on the orgs row itself; the account scope can
// neither lock a company row nor a membership row (both need an UPDATE policy). A company deleted, or a membership of the caller removed,
// between the read and the INSERT fails the /start (23503 or 42501), which is rolled back whole and can be repeated.
// DEPLOY ORDER: this migration, then the API of T-425 (the worker of T-427 and T-430 already sends the kind). Old code on the new schema
// is unchanged (it never writes the kind from an account scope).
// ROLLBACK ORDER: the API first, then this down (the API of T-425 fails every /start that moves a Telegram id without this policy). Rows
// already written stay and are still sent: they match the CHECK of 0004-20, which this down does not touch.
const { ORG, USER, migration, policy } = require('../config/migration.cjs');

const MOVED = `kind = 'telegram_moved_email' AND ${ORG} IS NULL
  AND EXISTS (SELECT 1 FROM public.memberships m WHERE m.org_id = outbox.org_id AND m.user_id = ${USER})
  AND EXISTS (SELECT 1 FROM public.telegram_claims c JOIN public.user_contacts uc ON uc.type = 'telegram' AND uc.value = c.telegram_id
    WHERE c.user_id = ${USER} AND uc.user_id <> ${USER} AND uc.user_id::text = outbox.payload->>'userId')`;

module.exports = migration(__filename, {
  up: [policy('outbox', 'claim_moved_mail', 'INSERT', null, MOVED)],
  down: ['DROP POLICY claim_moved_mail ON public.outbox;'],
});
