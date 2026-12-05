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
- every other channel and every personal contact sends with the **shared Dozor bot** (`TELEGRAM_BOT_TOKEN`).

The API side has the same split in its webhook path (`/api/v1/telegram/webhook/shared` or `/<channel id>`).

## Variables (PROVISIONAL, Q-24)

| Variable | |
|---|---|
| `TELEGRAM_BOT_TOKEN` | optional, the shared bot (`<id>:<secret>`) |
| `TELEGRAM_CALLBACK_KEYS` | required: base64 of 32 random bytes, comma separated, the first signs; the API has the same list |
| `PUBLIC_URL` | optional, https origin of the web app for «Открыть» |

## Callback data («Беру»)

`callback.ts`: 60 characters, base64url of kind + company id + incident id + 12 bytes of HMAC-SHA256. Kind `chat` (any
linked member of the company may press), kind `personal` (the MAC covers the person's id: only that person, in their private
chat). Nothing stored; a forged or altered button fails the MAC in the API. The API holds a copy of the file and the same
test vector.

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

## Not wired yet (follow-ups of T-053)

- `core/payload.ts`: `telegram` in `DELIVERY_CHANNELS`; `core/audience.ts`: one delivery per telegram channel.
- `worker.ts` / `config.ts`: `NOTIFIER_TELEGRAM=on|off` builds `TelegramSender` with `telegramSettingsFromEnv(env)`, the keyring and `globalThis.fetch`.
- the table `telegram_chat_problems` (below); until then pass `chatProblems: null`.

```sql
CREATE TABLE public.telegram_chat_problems (
  org_id uuid NOT NULL CONSTRAINT telegram_chat_problems_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE,
  channel_id uuid NOT NULL,
  problem text NOT NULL CONSTRAINT telegram_chat_problems_problem_check
    CHECK (problem IN ('bot_removed', 'no_rights', 'chat_not_found', 'topic_not_found', 'chat_migrated', 'bot_token_invalid')),
  since timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  CONSTRAINT telegram_chat_problems_pkey PRIMARY KEY (org_id, channel_id),
  CONSTRAINT telegram_chat_problems_channel_fkey FOREIGN KEY (org_id, channel_id)
    REFERENCES public.notification_channels (org_id, id) ON DELETE CASCADE
);
-- rls + tenantPolicy of config/migration.cjs
GRANT SELECT, INSERT (org_id, channel_id, problem, since, last_seen_at), UPDATE (problem, since, last_seen_at), DELETE
  ON public.telegram_chat_problems TO dozor_app;
-- down: DROP TABLE public.telegram_chat_problems;
```
