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
- Every mail carries the unsubscribe link `<STATUS_PUBLIC_URL>/<slug>/subscription?unsubscribe=<token>`, signed with the first key of
  `STATUS_LINK_KEYS` in the token layout of the API (`links.ts`; `apps/api/src/modules/public/links.test.ts` pins both copies), and the
  address of the page. Texts are Russian first, English below; times in the company's zone and UTC offset (`render.ts`).
- Settings (worker, PROVISIONAL names Q-24, the API's values): `STATUS_LINK_KEYS`, `STATUS_PUBLIC_URL`; with `NOTIFIER_EMAIL=on` both or
  neither. Without them the instance logs `notifier.status_email_off` at start and status mails wait for another instance (expiry 60 min).
- Maintenance sweep (`sweep.ts`, runs where the relay runs): announces windows with `now < starts_at <= now + 24 h`. dozor_system has no
  grant on `maintenance_windows`, so it walks the companies (`SWEEP_ORGS` per `SWEEP_TICK_MS`) and reads windows in each company's scope.

Known gaps: the sweep's latency grows with the number of companies (a migration granting dozor_system `SELECT (org_id, id, starts_at,
ends_at)` on `maintenance_windows` plus an index on `starts_at` would let it find due windows directly); repeating windows (`repeat`) are
announced only for their stored start; no `List-Unsubscribe` header (the mailer has no custom headers); Telegram and webhook subscriptions
stay 422 (Q-114).
