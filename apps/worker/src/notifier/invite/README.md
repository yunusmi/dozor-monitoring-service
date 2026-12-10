# Invite mail (T-251)

The letter of an invite goes through the outbox, so a mail server that is down for a while delays the letter instead of losing it.
The API writes the row; this directory sends it. Both use the claim, take and result of the notifier (`core/README.md`), so two
workers or a redelivered message never send a row twice.

| Row (`kind = invite_email`) | Written by | Handled by |
|---|---|---|
| `{v: 1, inviteId, locale, token}` | API `orgs/invite-delivery.ts` `invitePayload`, in the transaction of create and of resend | `mail.ts`: one letter |

- **Nothing personal in the row.** The CHECK `outbox_invite_check` of migration 0004-03 allows exactly these four keys, and so does
  `payload.ts`. `token` is the base64 of the `@dozor/crypto` envelope (purpose `invite-token`, bound to the company and the invite)
  of the invite token. The database keeps only the encrypted token and its hash.
- **Everything is read again when the row is sent.** This happens in one transaction of the company:
  - no invite row, or no company name: `invite_gone`;
  - the invite is accepted: `invite_accepted`;
  - `expires_at <= now`: `invite_expired`;
  - the decrypted token no longer matches `invites.token_hash` (a resend gives a new token to the same id, and a new invite to the
    address replaces the old one): `invite_replaced`.

  All four are written `expired`, no attempt is counted, and nothing is sent.
- **A token that cannot be decrypted fails the row at once** (`token_unreadable`). This happens when the key is missing from
  ENCRYPTION_KEY or the row is damaged. No instance would do better.
- **Mailer outcomes** are handled as for every mail (`email/email.ts` `mailOutcome`):
  - temporary: retried with the backoff of the outbox;
  - permanent: failed;
  - unknown: failed and never retried.

  The Message-ID is `<dozor-<outbox id>@NOTIFIER_MESSAGE_ID_DOMAIN>`, the same for every attempt.
- **The text** (`render.ts`, moved from the API) is Russian first, English for an English sender. The company name appears in the
  body only. The link is `<PUBLIC_URL>/invites/accept#token=<token>`, with the token in the fragment. Without PUBLIC_URL the letter
  carries the invite code.
- **Logs** come from the consumer: outbox id, kind and reason code only. They never contain the address, the token, its envelope,
  the link or the company name.
- **Settings** (worker, `src/config.ts`):
  - with NOTIFIER_EMAIL=on, ENCRYPTION_KEY is required: the API's keyring;
  - PUBLIC_URL is optional, PROVISIONAL Q-24, with the API's name and rules.

  An instance with NOTIFIER_EMAIL=off has no invite sender: its rows wait for an instance that has one (`notifier.no_sender`) and
  expire after 60 min.
- **One mailer per instance.** The email deliveries, the status page mail and the invite letters share the mailer that `worker.ts`
  makes from the SMTP settings. It is closed once at shutdown.

**Deploy order:**

1. Migration 0004-03.
2. This worker on every instance.
3. The API. A worker of before T-251 fails an `invite_email` row at once as unreadable.

**Open (owner):** a mail server that is down for longer than the outbox expiry (60 min from the row; the outbox defaults are kept)
loses the letter. The row ends `expired` and the admin resends.

Tests: `invite.test.ts` (payload, text, sender, through the consumer, logs) and `invite.integration.ts` (the database of the slot:
the row the API writes, an SMTP outage, a resend).
