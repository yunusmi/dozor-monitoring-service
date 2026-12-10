# Telegram module (T-053)

## `POST /api/v1/telegram/webhook/{bot}` (public, Telegram only)

- **Secret.** An Express middleware (`secret.ts`) checks `X-Telegram-Bot-Api-Secret-Token` before the pipeline, in constant
  time (`@dozor/crypto` `verifyTelegramSecretToken`). Missing, repeated or wrong header, an unreadable path, or the webhook
  switched off: 401 `unauthenticated`, always the same answer.
- **INTERIM Q-11.** `{bot}` is `shared` (secret = `TELEGRAM_WEBHOOK_SECRET`) or the channel id of a company bot (secret =
  `webhookSecretFor(master, channelId)`, HMAC, not stored). Whoever registers a company bot (`setWebhook`, follow-up of the
  channels module T-061) uses `webhookSecretFor`.
- **«Беру».** `ack.ts`: the signed callback (`callback.ts`, a copy of the worker's with the same test vector) is verified;
  the presser is the member whose verified telegram contact is `from.id`; then the same rules as `POST /incidents/{id}/ack`
  (company KEY SHARE, member share lock, incident FOR NO KEY UPDATE, `canChange`, core `acknowledge`, one UPDATE). The `acked`
  event carries `data.source = "telegram"` (the web timeline shows it). A forged, altered or foreign button changes nothing.
- **Repeat press.** A press on an incident already acknowledged changes nothing and is audited like the web ack's repeat
  (`incidents.ack` with `unchanged: "already_applied"`, empty diff otherwise); no realtime event is published.
- **Answer.** `answerCallbackQuery` in the webhook answer itself (Telegram runs it for the bot of the webhook), so the API
  needs no bot token.
- **Audit** (T-152, Q-62 answer 5). `ack.ts` writes the entry with a recorder of its own: actor the person (`user`), source
  `telegram`; the diff still says `via: "telegram"`. The webhook is not an audited route, so the request recorder is not used.

## `GET /api/v1/telegram/problems` (X8 banner)

Chats that refuse messages (written by the worker's Telegram sender), with `queued` and `expires_in_min` for
`NoticeBanner kind="channel"`. **Not registered yet.** `problems.ts`, the descriptor and `TelegramProblemsController` are
here, but `module.ts` does not list the controller: it reads the table `telegram_chat_problems`, which does not exist yet
(migration snippet in `apps/worker/src/notifier/telegram/README.md`). T-300 owns `module.ts` from here on, adds the
migration and registers the controller in the same change, so the route never answers 500 for a missing table.

## Variables (PROVISIONAL, Q-24)

`TELEGRAM_WEBHOOK_SECRET` (32..256 of `[A-Za-z0-9_-]`, Q-48) and `TELEGRAM_CALLBACK_KEYS` (the worker's list). Neither set:
webhook off (401). Only one set: the API does not start.

## TODO-contracts

`descriptors.ts` moves to `packages/contracts/src/telegram` (and `all-endpoints`).
