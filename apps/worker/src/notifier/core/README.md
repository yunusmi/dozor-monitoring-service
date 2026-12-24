# Notifier (T-052)

The notifier turns `outbox` rows into deliveries. The pieces are:

- `core/` holds the relay, the consumer, the fan-out, the payloads and the texts.
- `email/` and `webhook/` hold the senders.

Postgres is the source of truth and RabbitMQ only carries claims. Delivery is **at least once**.

> This file lives in `core/`, because `apps/worker/src/notifier/` itself is outside the owns of T-052.

**Branded HTML (T-485).** Every mail of the notifier (alerts, notices and the digest, status subscribers, invites, account notices)
gets an HTML part in the one layout of `@dozor/mailer/layout`: the header image and the footer mark by absolute URL on PUBLIC_URL
(`/brand/email-header-1200x200.png` width 600, `/brand/email-footer-mark-36.png` width 18), the body either the text of the mail as
escaped paragraphs or, for an alert with a tenant template, the template as core rendered and sanitised it (the layout goes around it;
the sanitiser is not loosened). The text part is unchanged. Without PUBLIC_URL (option `brandOrigin`, `publicUrl` for invites) a mail
is as before: plain text, or the bare tenant HTML; a layout that would pass the body limit of the mailer falls back the same way.

**Built-in texts (T-334).** The words, subject and plain text of the built-in messages (sent when a company has no template for the
event and channel, or one that cannot be rendered) live in `@dozor/core/notify` (`builtin.ts`); `core/render.ts` only binds them to the
facts of a message. The API builds the default template of the N5 editor from the same words (core `defaultTemplate`), so the editor of
a company that never saved a template starts from the built-in text, in the language of the caller. A saved default renders like the
built-in text with two known differences: the start comes from the `datetime` filter in the zone of the company instead of an ISO
instant in UTC, and a blank title stays blank instead of the fallback title. The swap notices (T-260) and the digest texts (T-328) are
built-in only and stay in the worker.

**Language of the texts (T-264, T-326).** The built-in texts exist in Russian and English. A person recipient (email or push contact,
private Telegram chat) whose `users.locale` is exactly `en` gets English; any other value, a missing one, a member who left and every
company channel (an address list, a webhook, a chat of the company) get Russian. There is no company default language (`orgs` has no
locale). The senders read the locale once per attempt, inside the tenant scope: `loadUserLocale` (a member of this company only; RLS
hides the memberships of other companies), which the email and Telegram senders call only after the acknowledgement check, or, in the
push sender, the membership row it share-locks anyway (`FOR KEY SHARE OF m`, the user row only read). A database error there retries
the attempt like any other read. Tenant templates render the same in either language. The Telegram buttons «Беру» / «Открыть» of a
private chat follow the same rule: an `en` person gets «Take it» / «Open» (`telegram/format.ts` `BUTTON_LABELS`, the words of the web
app's N5 preview); a chat of the company keeps the Russian buttons.

**Who was paged (T-380).** The fan-out of an incident message whose audience pages (`PAGE_AUDIENCES` in `pages.ts`: `step0`, `repeat`,
`escalation`, `incident`, `admins`; never `recovery`) writes one `incident_pages` row per member it planned a personal delivery for. It
is written in the same transaction as the deliveries, inside a savepoint.

- Each row holds the company, the message (the outbox id), the person, the incident and `at`. `at` is the earliest due time of that
  person's deliveries.
- The record must never stop a page. Any failure of it is rolled back to the savepoint and the deliveries commit as before. Examples:
  the table is missing, a lock times out, a value is bad. The failure is logged as `notifier.page_record_failed` (level error) with the
  error code and the SQLSTATE only.
- The writer takes FOR KEY SHARE locks on the company, then the incident, then the memberships. A member who left meanwhile is left
  out, not an error.
- The writer inserts with `ON CONFLICT DO NOTHING`, so a fan-out that runs again records no page twice.
- The analytics read it; see `apps/api/src/modules/analytics/README.md`.
- Deploy order: migration 0004-16 before this worker. On the old schema the people are still paged, but those pages are not recorded
  (one `notifier.page_record_failed` line per message).

## 1. Inserting into the outbox (engine and API contract)

Producers write a row with role `dozor_app`, in the same transaction as the change that causes it. That role may write only the columns below:

```sql
INSERT INTO outbox (org_id, kind, payload [, max_attempts, due_at]) VALUES ($1, 'notify', $2::jsonb)
```

- `status`, `attempts`, `next_retry_at`, `last_attempt_at` and `retry_delay_ms` belong to the notifier (`dozor_system`). Producers never set them.
- `kind` is one of `notify`, `webhook`, `status_email` or `invite_email` (`realtime` rows have a relay of their own). Producers write `notify`; the fan-out writes children of kind `notify` (email) and `webhook`. `status_email` is the mail of status pages (`../status/README.md`), `invite_email` the letter of an invite, written by the API (`../invite/README.md`).
- `payload` is a strict object, versioned with `v: 1` and told apart by `source`:
  - **`source: 'incident'`** — `{v, source, incidentId, envId, severity, reason, audience, index?}`. It is written by `incidents/notifications.ts` and by the escalation timer.
    - `audience` is one of `step0 | repeat | escalation | incident | recovery | admins`.
    - `admins` is written only by the escalation timer (`escalation/store.ts` `adminsPayload`, reason `escalation_invalid`). It pages the admins of the environment (owner and admin memberships, at most core `MAX_ADMINS`) with its own template event `escalation_invalid` and a built-in text in the language of each admin (see "Language of the texts"; Russian: "Копия политики эскалации инцидента #N повреждена, таймер эскалации остановлен, ..."). It does not read the policy copy.
    - Like `round_invalid`, the event has no tenant template and no company channel: the routes of `escalation` and the channels of a step are not used, only the contacts of the admins.
    - INTERIM Q-103 (open): the personal rules of each admin apply and the severity of the incident is used. Both are named parameters, `adminsPageRules` and `adminsPageSeverity` of `ADMINS_PAGE_INTERIM_Q103` (`audience.ts`; option `adminsPage` of the fan-out). The other answers are `whatever_their_rules` (every verified contact at once) and `critical` (always the critical rules).
    - An admin without a verified contact is reported as `notifier.person_without_contact` and not paged.
    - Any other audience fails validation: the row fails at once, as unreadable, and nobody is paged.
    - Writers should build the payload with `incidentNotifyPayload()` or the `IncidentNotify` type from `payload.ts`.
    - New audiences must be added to `AUDIENCES` in `payload.ts` and to `eventOf`, `stepIndexOf` and `#incident` in `fanout.ts` before any producer writes them.
  - **`source: 'round_invalid'`** — `{v, source, checkId, envId, roundAt, field}`. Build it with `roundInvalidPayload()`. It pages the company admins with a built-in text.
    - `field` is a path that core named. It is never a value.
  - **`source: 'delivery'`** — children written by the fan-out only: one row per recipient, with `parent` set to the id of the parent row and a dedup `key`.
  - **`source: 'channel_test'`** (T-333) — `{v, source, channel: 'push', channelId, userId}`, written by the API for `POST /channels/{id}/test` of a push channel (`queuePushTest`). The consumer gives it to the push sender like a delivery (a missing sender waits); it goes to the devices of `userId`, the person who asked, after the channel and the membership are read again. Schema and reader: `../channel-test/payload.ts`.
- `due_at` postpones the first attempt by at most `MAX_WAIT_MS` (60 min). The expiry of 60 min counts from `created_at`, or from the due time when there is one.
- **`source: 'notice_hold'`** (T-369) — `{v, source, parent, key, hop, at, about}`, written only by the planner of `../oncall` as a child of a swap notice or a shift reminder whose step quiet hours postpone (owner 2026-12-20: delivered after quiet hours, not dropped). A longer wait than `MAX_WAIT_MS` is a chain of such rows, each due at the next step time or `MAX_WAIT_MS` after it was written; every hop checks again that the notice still matters (the swap request still pending, the shift not started more than 60 min ago, the reminded shift still the person's) before it writes the notices that are due. Bounds: `MAX_HOLD_MS` (48 h) after the message, `MAX_HOLD_HOPS` (100) hops. A notifier of before T-369 fails such a row as unreadable, so every instance is deployed before one plans a hold. If the notifier is down longer than a hop's expiry, the chain ends there and the held notice is lost, like any expired row.
- The decision instant of an `incident` message is `payload.at`, or the row's `created_at` when the payload has none (T-212; never the time of processing). On-call, the shift check, quiet hours and the delays of personal rules all count from that instant, not from when the relay or the consumer got to the row. `payload.planBase` replaces the stored plan base only for the audiences whose step index also comes from the payload (`step0`, `escalation` with `index`).
- Payloads carry ids and codes only. Addresses, titles and texts are read at send time, so a recipient removed in the meantime gets nothing.

## 2. Claim and take: delivery state machine

1. **Relay** (`relay.ts`, every instance, every 1 s):
   - It takes the time from Postgres with `SELECT now()`.
   - It polls `pending AND (next_retry_at IS NULL OR next_retry_at <= now OR created_at > now+skew OR last_attempt_at > now+skew)`, using `FOR NO KEY UPDATE SKIP LOCKED`.
   - For each row it calls core `decideSend`:
     - **expire / fail:** writes the status.
     - **wait:** writes `store` when core gives one (the wait after a clock step back ends only through this write).
     - **send:** writes a **claim**: `last_attempt_at = now`, `next_retry_at = now + CLAIM_LEASE_MS (60 s)` and `retry_delay_ms = lease`. Attempts are not counted.
   - It always logs `problems`.
   - After the commit it publishes `{orgId, id, claimedAt, leaseUntil}` to the quorum queue `dozor.notify.deliver`, with confirms.
   - Each message gets a broker `expiration` equal to what is left of its claim: a copy of a lapsed claim is useless, so the broker drops it.
   - If no claim time is left after the pass, nothing is published (`notifier.claims_lapsed`).
   - While the broker is down, the relay claims nothing.
2. **Consumer** (`consumer.ts`) **takes** the row with a single conditional UPDATE:
   - The condition is `status = 'pending' AND last_attempt_at = claimedAt AND next_retry_at = leaseUntil`.
   - The take sets `next_retry_at = now + TAKE_LEASE_MS (180 s)`.
   - Of two copies of a message, or of two instances, exactly one takes the row; the others are stale (`notifier.message_stale`).
   - A taken row that is already past its expiry is written `expired` and is not handled (`expiredAtTake`).
   - **This check is stricter than the relay's (T-229).** The take uses core `isExpired` from the anchor (creation, or due time capped at `MAX_WAIT_MS`) and does not run `decideSend`:
     - `decideSend` adds `restartCost` (one retry delay) to the anchor of a row whose wait was restarted after the database clock went back. The claim overwrites `next_retry_at`, the only trace of that restart, so the take cannot recompute it.
     - On a claimed row `decideSend` would give the same expiry when `attempts > 0`, but it would answer `wait`, because the claim ends in the future. When `attempts = 0` and the claim ends before the due time, which happens only after a clock jump, it would add the whole first wait and could let an expired message out.
     - The result: after a clock step back, a row the relay kept alive only by `restartCost` is expired at the take. A message may be dropped up to one retry delay early, but it is never sent past its expiry.
3. **Handler** (fan-out, email or webhook) runs with a signal that aborts `TAKE_MARGIN_MS` (30 s) before the take lapses. Its result is written after that, while the take still holds.
   - If this instance has no sender for the channel, the delivery waits `NO_SENDER_WAIT_MS` for another instance. No attempt is counted, and the expiry bounds the wait. The same applies to a `status_email` row without its status handler and to an `invite_email` row without the invite sender (NOTIFIER_EMAIL=off).
   - The fan-out therefore writes deliveries for every channel that has a delivery kind, so instances may differ in their senders.
   - **Misconfiguration: no instance has the sender** (for example, no SMTP configured anywhere). Such rows are never sent and never fail:
     - They cycle about once a minute: the relay claims, a consumer takes and defers 60 s, then the relay claims again.
     - Each cycle logs `notifier.no_sender` and `notifier.deferred`, and `attempts` stays 0.
     - The row is `expired` 60 min after its anchor, by the relay or at the take (`notifier.expired`). Recipients get nothing on that channel.
     - Watch for repeated `notifier.no_sender` lines for the same channel: the fix is to configure the sender on at least one instance.
4. **Result:** core `applyAttempt` decides the next state (sent, retry with backoff, failed or expired). It is written only while the take holds (conditional on the take values).
   - `cancelled` (recipient gone, or the incident acknowledged with `cancelOnAck`) is written as `expired` without counting an attempt.
   - A mail result `unknown` is never retried. It becomes `failed`, with a `delivery_unknown` note on the incident and a log line.
5. Every message is acked. A lost message, a crash or a lost broker all end the same way: the claim or the take lapses and the relay claims the row again.
   - A crash after a send and before its result is written gives one more send after the take lease.

## 3. Webhook receiver contract

A delivery is one `POST` of a JSON body. It is sent over https in production, never follows redirects, and times out after at most 15 s.

**Headers:**

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `User-Agent` | `Dozor-Webhook/1` |
| `X-Dozor-Delivery` | `dozor-<outbox id>`: the same for every attempt of the delivery |
| `X-Dozor-Event` | `warning`, `critical`, `escalation`, `recovery`, `round_invalid` or `escalation_invalid` (the last two are pages of the admins with a built-in text; no company channel is routed to them today) |
| `X-Dozor-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256>` (only when the channel has a secret) |

**Verifying a delivery:**

1. **Canonical string** (core `webhookCanonicalString`): `dozor-webhook-v1` LF `<t>` LF `<X-Dozor-Delivery>` LF `<raw body>`.
   - The raw body is the exact bytes received, before any JSON parsing.
2. **Signature:** compute HMAC-SHA256 of that string with the channel secret.
   - Compare it in constant time with every `v1=` value; several `v1=` values may appear while a secret is being rotated.
   - `verifyWebhook` of `@dozor/crypto/hmac` does this.
3. **Replay window:** reject `t` outside ±300 s of your clock, the same check as core `checkReplayWindow(t, now, 300)`.
4. **Duplicates:** delivery is **at least once**, so dedupe by `X-Dozor-Delivery`.
   - Keep the ids seen for at least the replay window plus the outbox expiry (60 min).
5. **Response:**
   - 2xx counts as delivered.
   - 408, 425, 429 and 5xx are retried. `Retry-After` is honoured, up to 1 h.
   - Other 4xx and 3xx fail the delivery for good.

**Sender behaviour:**

- If a channel names a secret that is missing or unusable (`webhookSecretProblem`), the delivery fails. It is never sent unsigned.
- Target addresses follow the network policy of `@dozor/checkers`. Every DNS answer is checked; the connection goes to the checked IP, with SNI and `Host` set to the name and the certificate checked against that name.
