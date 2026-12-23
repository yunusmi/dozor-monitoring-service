# Status page mail, Telegram and webhook (T-271, T-381)

Confirmed subscribers of a public status page get mail, a Telegram message or a signed POST for published updates and for
maintenance 24 h ahead (BUSINESS_LOGIC 7). Everything goes through the outbox kind `status_email` (the name is historical: every
channel of a subscriber uses it) and the claim/take of the notifier (`core/README.md`): two workers or a redelivered message never
send a row twice.

| Row (`kind = status_email`) | Written by | Handled by |
|---|---|---|
| `{v:1, source:'status_update', pageId, updateId}` | API `status/updates.ts` `publishStatusUpdate`, in the transaction of the update | `fanout.ts`: one child per subscriber |
| `{v:1, source:'delivery', parent, pageId, subscriberId, subject}` | the fan-out (parent = outbox id of the update row) or `sweep.ts` (parent = `maintenance:<window>:<start ms>`) | `mail.ts`: one message by the subscriber's type |
| the same with subject `webhook_confirm {issuedAt}` or `webhook_manage`, parent `subscription:<subscriber>:<ms>` | API `public.controller.ts` (webhook subscribe), in its transaction | `mail.ts`: the confirmation POST |

- Channels (`mail.ts` `StatusMailSender`, by `subscribers.type`): `email` through the mailer; `telegram` a plain-text `sendMessage`
  (no parse mode, cut to 4096 UTF-16 units without splitting a pair) through the shared bot to the private chat id of `value`;
  `webhook` a JSON POST (`render.ts` `webhookBody`: events `status.update`, `status.maintenance`, `subscription.confirm`,
  `subscription.active`) through `webhook/http.ts` `postJson`, so the SSRF policy of the webhook channel applies (resolved addresses
  checked, redirects never followed, schemes, ports and timeout of `WEBHOOK_*`). It is signed like the webhook channel
  (`X-Dozor-Signature: t=..,v1=..`, `webhookCanonicalString`) with the subscriber's own secret, derived from the keyring and the
  row's `confirm_issued_at` (the confirming request; a new subscription after a stop gets a new secret, review I-2; a webhook row
  without it fails `status.webhook_unkeyed`) (`@dozor/crypto/keyring` `statusWebhookSecrets`: the active key first, at most 4, so a
  key rotation keeps receivers verifying). The secret
  and the confirmation token are made at send time from the ids (and the issue time): never stored, never in the outbox, never logged.
  The secret is sent only in the bodies of `subscription.confirm` and `subscription.active`, to the subscribed URL.
- Webhook confirmation: sent only while the subscriber is unconfirmed and its stored `confirm_hash` and `confirm_issued_at` are those
  of this row's issue time (`links.ts` `webhookConfirmLink`, the same HMAC as the API's); an older request or a confirmed row is
  `subject_gone`. The manage row needs a confirmed subscriber. A webhook confirmation is cancelled when the first STATUS_LINK_KEYS key
  differs from the API's.
- A channel this instance has no sender for (no shared bot token, no `NOTIFIER_WEBHOOK`) answers `retry` (`status.no_sender_<type>`),
  nothing written; NOTE: a handler's retry counts an attempt, so such a row expires after the row's attempts (5) or its 60 minutes if
  no instance with that sender takes it (a missing status handler, by contrast, defers without counting).
- Telegram refusals: 403 (bot blocked or removed) and `chat not found` stop the subscriber (`unsubscribed_at`, the confirm hash cleared)
  with `STATUS_TELEGRAM_PARAMS.refused = 'stop'` (INTERIM; `keep` only fails the row). 429 retries after `retry_after`; 401/404 of the
  token retry (`telegram.bot_token_invalid`). A Telegram `value` that is not a private chat id fails the row
  (`status.telegram_value_malformed`).
- Who gets a row (`children.ts`, one `INSERT ... SELECT`): email, telegram and webhook subscribers of the page with `confirmed_at` set and no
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
  Telegram rows need the shared bot token (`TELEGRAM_BOT_TOKEN`, `SHARED_BOT_INTERIM_Q114`), webhook rows `NOTIFIER_WEBHOOK` (its keyring
  and HTTP policy, shared with the webhook channel); `worker.ts` `senders()` wires both. The status sender exists only with
  `NOTIFIER_EMAIL=on` and the links set (config.ts reads the links only then), so an instance without email takes no status row at all.
- Maintenance sweep (`sweep.ts`, runs where the relay runs): announces windows with `now < starts_at <= now + 24 h`. dozor_system has no
  grant on `maintenance_windows`, so it walks the companies (`SWEEP_ORGS` per `SWEEP_TICK_MS`) and reads windows in each company's scope.

Known gaps: the sweep's latency grows with the number of companies (a migration granting dozor_system `SELECT (org_id, id, starts_at,
ends_at)` on `maintenance_windows` plus an index on `starts_at` would let it find due windows directly); repeating windows (`repeat`) are
announced only for their stored start; no `List-Unsubscribe` header (the mailer has no custom headers); Telegram and webhook rows need an
instance with email on (above); deploy the worker before the API of T-381 (an older worker fails the `webhook_*` subjects as unreadable).
Tests: `status.test.ts`, `subscribers.test.ts`, `status.integration.ts`.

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
