# Account notices (T-427)

Letters about an account, not about an incident: the ownership transfer of a company (owner answer Q-135) and a Telegram that was linked
to another Dozor account (owner answer Q-136). They go through the outbox, so a mail server that is down for a few minutes delays the
letter instead of losing it. The API writes the row in the transaction of the change; this directory sends it. Both use the claim, take
and result of the notifier (`core/README.md`): two workers or a redelivered message do not send a row twice at the same time, but
delivery is **at least once** (a crash after the mail server accepted the letter sends it again after the take lease, with the same
Message-ID).

| Row | Payload | Written by | Handled by |
|---|---|---|---|
| `ownership_email` | `{v: 1, recipient: previous_owner\|new_owner, previousOwnerId, newOwnerId, locale}` | API `orgs/ownership-mail.ts` (T-420), two rows in the transaction of the transfer | `mail.ts` |
| `telegram_moved_email` | `{v: 1, userId, locale}` | API of T-425, in the transaction of the Telegram link | `mail.ts` |

- **Nothing personal in the row.** The CHECKs `outbox_ownership_check` and `outbox_telegram_moved_check` of migration 0004-20 allow
  exactly these keys, and so does `payload.ts`: no address, no name, no Telegram id, no other account. The two ids of a transfer differ.
  A row that does not match is failed at once as unreadable (never retried, never logged).
- **Everything is read again when the row is sent**, in one transaction of the company of the row, with the recipient as `app.user_id`:
  - the recipient's address through the account's own policy, so a former owner whom the new owner removed at once still gets the
    letter; no account: `recipient_gone`; `email_verified_at` empty: `address_unverified`;
  - ownership_email: the company name now (no row: `company_gone`) and the other side of the transfer as a member of the company, named
    by `users.name`, else by the address; a counterpart who is no longer a member is not named ("другому участнику" / "Бывший
    владелец", "another member" / "The former owner");
  - telegram_moved_email reads nothing but the account: it never names the Telegram account or the account that took it. The account
    need not be a member of the company of the row.

  The three reasons are written `expired`, no attempt is counted, and nothing is sent.
- **The text** (`render.ts`) is the owner's text of Q-135 and Q-136, Russian or English by the `locale` of the row (the language of the
  recipient's account when the API wrote it). Subjects are short and carry no name. Names and the company name are put into the body
  on one line (control characters and line breaks become a space), at most 120 characters.
- **Mailer outcomes** are handled as for every mail (`email/email.ts` `mailOutcome`): temporary -> retried with the backoff of the
  outbox (5 attempts at about 0, 30, 90, 210 and 450 s), permanent -> failed, unknown -> failed and never retried. The mail kind is
  `auth`. The Message-ID is `<dozor-<outbox id>@NOTIFIER_MESSAGE_ID_DOMAIN>`, the same for every attempt.
- **Logs** come from the consumer: outbox id, company id, kind and reason code only, never an address, a name, a user id or the company
  name.
- **Settings:** none of its own. With NOTIFIER_EMAIL=on the instance has the sender (the one mailer of the instance, `worker.ts`); the
  addresses are not encrypted, so no ENCRYPTION_KEY is needed. An instance without it lets the rows wait for one that has it
  (`notifier.no_sender`); they expire after 60 min.

**Deploy order:**

1. Migration 0004-20.
2. This worker on every instance.
3. The API: T-420 (ownership_email), T-425 (telegram_moved_email). A worker of before T-427 fails a row of either kind at once as
   unreadable (the letter is lost).

Rollback: the API first, then the worker, then the down of 0004-20, which deletes the rows of both kinds.

Tests: `account.test.ts` (payloads, texts, sender, through the consumer, logs) and `account.integration.ts` (the database of the slot:
the rows the API writes, two consumers, an SMTP outage, a removed former owner, a missing or unverified recipient, the CHECKs).
