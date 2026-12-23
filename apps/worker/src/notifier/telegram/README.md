# Telegram channel of the notifier (T-053)

`TelegramSender` delivers one outbox row of the `telegram` channel: one `sendMessage` to a chat of the company (a
`notification_channels` row of type telegram, `chat_id` and optional forum `topic_id`) or to the private chat of a person's
verified contact (`user_contacts` type telegram, the value is the Telegram user id). The message is HTML (`parse_mode HTML`):
the tenant template of (event, telegram) rendered by core, else the built-in text. The N5 keyboard has «Беру» (a signed
callback, only while the incident is `triggered` on warning/critical/escalation) and «Открыть» (`PUBLIC_URL/incidents/<id>`,
https only).

## INTERIM Q-11: shared bot or a bot per company

Open product question. Both stay possible:

- a channel whose config names `bot_token: {secret: "<name>"}` (contracts `TelegramConfig`) sends with that **company bot**;
  the token is an encrypted secret of the company (`secrets`/`secret_values`, per environment, mockup name `telegram-bot-token`);
- every other channel and every personal contact sends with the **shared Dozor bot** (`TELEGRAM_BOT_TOKEN`), a channel only to a
  confirmed chat (below).

The API side has the same split in its webhook path (`/api/v1/telegram/webhook/shared` or `/<channel id>`).

## Variables (PROVISIONAL, Q-24)

| Variable | |
|---|---|
| `TELEGRAM_BOT_TOKEN` | optional, the shared bot (`<id>:<secret>`) |
| `PUBLIC_URL` | optional, https origin of the web app for «Открыть» |

`TELEGRAM_CALLBACK_KEYS` (T-053) is not read since T-301: the buttons are signed under the keyring (`ENCRYPTION_KEY`, required with
`NOTIFIER_TELEGRAM=on` anyway). The API keeps that list for a while to verify buttons already sent (API telegram README, rolling deploy).

## Callback data («Беру»)

`@dozor/crypto/hmac` `signTelegramCallback` (T-301, one codec for the worker and the API): 60 characters, base64url of kind +
company id + incident id + 12 bytes of HMAC-SHA256 under the keyring label `dozor/v1/mac/telegram-callback` (active key; the API
accepts every key of the keyring, so a rotation of `ENCRYPTION_KEY` keeps sent buttons valid until the old key is removed). Kind
`chat` (any linked member of the company may press), kind `personal` (the MAC covers the person's id: only that person, in their
private chat). Nothing stored; a forged or altered button fails the MAC in the API.

## Outcomes

| Telegram | Outbox |
|---|---|
| ok | sent, the X8 banner of the channel is cleared |
| 429 | retry after `retry_after` (core takes the longer of it and the backoff) |
| 5xx, network, timeout | retry (at least once: a timeout after Telegram took the message may repeat it) |
| a chat of the company refuses (403, no rights, chat/topic gone, migrated, bot token invalid) | X8 banner marked, **retry every 15 min until the 60 min expiry** (INTERIM, X8 «алерты ждут в очереди и будут погашены через N мин») |
| the private chat of a person refuses | failed |
| another 4xx | failed |

Logs carry org, outbox, channel ids and codes only: never the token (it is in the URL path), the chat id or the text.

## Wiring (T-300)

- `core/payload.ts` lists `telegram` in `DELIVERY_CHANNELS`; `core/audience.ts` writes one delivery per enabled telegram channel.
- `worker.ts` / `config.ts`: `NOTIFIER_TELEGRAM=on|off` (required with `WORKER_NOTIFIER=on`) builds `TelegramSender` with
  `telegramSettingsFromEnv(env)` (kept in a `Secret`), the keyring (`ENCRYPTION_KEY`, required with it), `globalThis.fetch` (tests:
  `startWorker(..., { telegramFetch })`) and `SQL_CHAT_PROBLEMS`. Variables: [the worker README](../../../README.md), section Telegram.
- The X8 banner lives in `telegram_chat_problems` (migration `packages/database/migrations/0004-05-telegram-chat-problems.cjs`: one row per
  channel, RLS tenant policy, `dozor_app` selects, inserts, updates the problem and its times, deletes). The API reads it in
  `GET /api/v1/telegram/problems`.

## Q-114: the shared bot writes only to confirmed chats (T-372)

The owner's answer to Q-114 (2026-12-20): a chat of a channel on the shared bot is used only after a one-time code of the channel was
posted inside it (API `modules/telegram/chat-proof.ts`). The API writes the chat of that Telegram update into the config as `chat_id`
and `chat_proof.confirmed.chat_id`. The sender (`channelAddress`, `sharedChatConfirmed`) writes with the shared bot only while the two are
equal; anything else (no proof, a proof of another chat, a proof of another form, an `@username`) fails as `telegram.chat_unconfirmed`
before Telegram is called, also for a notice. It is read at every send, so a chat moved after the fan-out is never written to. A company
bot needs no proof. A personal contact is a Telegram account the person linked (T-302; the last account owns it, T-371).

A migrated group is not followed: Telegram's `migrate_to_chat_id` answer is a `chat_migrated` refusal (X8 banner, retried until the
expiry) and the admin confirms the new supergroup with a new code.

Whether the shared bot is used at all is the composition's (`SHARED_BOT_INTERIM_Q114` in `core/audience.ts`, read by worker.ts for the
token of this sender, and `NOTICE_SENDERS` in `core/index.ts`). With `none`, a channel of the shared bot is reported as
`notifier.telegram_shared_bot_channel`, a personal step or contact as `notifier.telegram_shared_bot_contact`, and the sender gets no
shared token (`telegram.no_shared_bot`).
