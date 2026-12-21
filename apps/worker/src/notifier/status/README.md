# Status page mail (T-271)

Confirmed subscribers of a public status page get mail for published updates and for maintenance 24 h ahead
(BUSINESS_LOGIC 7). Everything goes through the outbox kind `status_email` and the claim/take of the notifier
(`core/README.md`): two workers or a redelivered message never send a row twice.

| Row (`kind = status_email`) | Written by | Handled by |
|---|---|---|
| `{v:1, source:'status_update', pageId, updateId}` | API `status/updates.ts` `publishStatusUpdate`, in the transaction of the update | `fanout.ts`: one child per subscriber |
| `{v:1, source:'delivery', parent, pageId, subscriberId, subject}` | the fan-out (parent = outbox id of the update row) or `sweep.ts` (parent = `maintenance:<window>:<start ms>`) | `mail.ts`: one mail |

- Who gets a row (`children.ts`, one `INSERT ... SELECT`): email subscribers of the page with `confirmed_at` set and no
  `unsubscribed_at`, the page's `options.subscriptions` not `false`, and a choice of components that is empty (whole page) or meets the
  components the message touches. An unconfirmed subscriber never gets a row. A subscriber with a row of the same group gets none (dedup on
  the fan-out index `outbox_children_idx`); writers of a group are serialised by a row lock (page row for an update, window row for
  maintenance, `NO KEY UPDATE`).
- Touched components: an update of an incident touches the components that show the incident's root service; an update with no incident,
  or one that touches nothing, goes to the whole page (`STATUS_MAIL_PARAMS.untouchedUpdate`, INTERIM, open). Maintenance touches the
  components that show one of its services.
- At send time everything is read again: subscriber stopped or unconfirmed, page gone or subscriptions off -> `recipient_gone`; update gone,
  window moved, deleted or over -> `subject_gone`; both are written `expired`, nothing is sent. The log carries ids and codes only, never an
  address or whether an address is subscribed.
- Every mail carries the lasting unsubscribe link `<STATUS_PUBLIC_URL>/<slug>/subscription?unsubscribe=<token>` of the subscriber
  (T-270): format v2 of the API (`links.ts`; `apps/api/src/modules/public/links.test.ts` pins both copies), an HMAC of company, page and
  subscriber id under the first key of `STATUS_LINK_KEYS`, the same in every mail. Its SHA-256 hash is written to
  `unsubscribe_links` (one row per first key, newest 8: `KEEP_UNSUBSCRIBE_HASH`, the statements of the API) in the transaction of the send, which commits before the mail is handed to SMTP; the API
  checks the hash, not the key, so links outlive a change of the first key and a rename of the slug. Plus the address of the page. Texts are Russian first, English below; times in the company's zone and UTC offset (`render.ts`).
- Settings (worker, PROVISIONAL names Q-24, the API's values): `STATUS_LINK_KEYS`, `STATUS_PUBLIC_URL`; with `NOTIFIER_EMAIL=on` both or
  neither. Without them the instance logs `notifier.status_email_off` at start and status mails wait for another instance (expiry 60 min).
- Maintenance sweep (`sweep.ts`, runs where the relay runs): announces windows with `now < starts_at <= now + 24 h`. dozor_system has no
  grant on `maintenance_windows`, so it walks the companies (`SWEEP_ORGS` per `SWEEP_TICK_MS`) and reads windows in each company's scope.

Known gaps: the sweep's latency grows with the number of companies (a migration granting dozor_system `SELECT (org_id, id, starts_at,
ends_at)` on `maintenance_windows` plus an index on `starts_at` would let it find due windows directly); repeating windows (`repeat`) are
announced only for their stored start; no `List-Unsubscribe` header (the mailer has no custom headers); Telegram and webhook subscriptions
stay 422 (Q-114).

## Automatic update of a Critical incident (T-268, `auto.ts`)

BUSINESS_LOGIC 7: page option `critical_template` (off when missing) with the text `critical_message` (contracts
`StatusPageServerOptions`). The incident fan-out (`core/fanout.ts`), after the people were paged and committed, runs it in a transaction
of its own for a `step0` message with reason `opened` and severity critical: every page with the option on that shows the root service
gets ONE `status_updates` row (state `investigating`, the text as it is) with its `status_email` row, plus one `status_page` incident
event (actor null, `auto: true`). Once per incident and page: the page rows are locked `NO KEY UPDATE` in id order and a page that
already has an update of the incident gets none (a rerun, two workers, or a person who published first). Skipped: incident gone or
resolved, no root service, archived or non-production environment, blank or broken template (codes logged, never values). A thrown
error retries the parent; the rerun writes no child and no update twice. The on-call person edits it by publishing the next update.
Open parameters: `AUTO_UPDATE_PARAMS` (`reasons`, `state`, `environments`, `maxPages`). Test: `auto.test.ts`, `auto.integration.ts`.
