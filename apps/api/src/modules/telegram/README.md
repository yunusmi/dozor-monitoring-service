# Telegram module (T-053, T-301)

The descriptors live in `@dozor/contracts/telegram` (T-301; rows in the reviewed endpoint table).

## `POST /api/v1/telegram/webhook/{bot}` (public, Telegram only)

- **Secret.** An Express middleware (`secret.ts`) checks `X-Telegram-Bot-Api-Secret-Token` before the pipeline, in constant
  time. Missing, repeated or wrong header, an unreadable path, or the shared bot's path without `TELEGRAM_WEBHOOK_SECRET`:
  401 `unauthenticated`, always the same answer.
- **INTERIM Q-11.** `{bot}` is `shared` (secret = `TELEGRAM_WEBHOOK_SECRET`) or the channel id of a company bot. A company
  bot's secret is `telegramWebhookSecret(keyring, channelId)` of `@dozor/crypto/hmac` (T-301: keyring label
  `dozor/v1/mac/telegram-webhook`, 43 characters, not stored), checked under every key of the keyring. It is no longer derived
  from `TELEGRAM_WEBHOOK_SECRET` (T-053 review I3: that secret is the header of every shared-bot update). The registrar of
  company bots (alerting `telegram.ts`, `channelSecret`) uses the same function.
- **Bot bound to the company (T-301).** On `/webhook/<channel id>` the press is refused as invalid unless that id is a
  `telegram` channel of the company named in the button (`ack.ts`, step 1a, in the tenant scope of that company). Enabled or
  not does not matter (see the rule below). The shared path binds nothing (INTERIM Q-114: the shared bot writes to nobody).
- **«Беру».** `ack.ts`: the signed callback (`@dozor/crypto/hmac` `decodeTelegramCallback` / `verifyTelegramCallback`, the same
  codec the worker signs with) is verified; the presser is the member whose verified telegram contact is `from.id`; then the
  same rules as `POST /incidents/{id}/ack` (company KEY SHARE, member share lock, incident FOR NO KEY UPDATE, `canChange`, core
  `acknowledge`, one UPDATE). The `acked` event carries `data.source = "telegram"` (the web timeline shows it). A forged,
  altered or foreign button changes nothing.
- **Repeat press.** A press on an incident already acknowledged changes nothing and is audited like the web ack's repeat
  (`incidents.ack` with `unchanged: "already_applied"`, empty diff otherwise); no realtime event is published.
- **Answer.** `answerCallbackQuery` in the webhook answer itself (Telegram runs it for the bot of the webhook), so the API
  needs no bot token.
- **Audit** (T-152, Q-62 answer 5). `ack.ts` writes the entry with a recorder of its own: actor the person (`user`), source
  `telegram`; the diff still says `via: "telegram"`. The webhook is not an audited route, so the request recorder is not used.

### One bot token on several channels (T-061 review, T-301)

Telegram keeps one webhook per bot: when two channels name the same bot token, the last `setWebhook` (a create, a config
change or a test of either channel) wins and every press of that bot arrives on that channel's path. The rule (documented,
not refused):

- **Same company:** works. Any telegram channel of the button's company opens the binding, so the presses of both chats ack.
  If the channel that registered last is deleted, the bot still posts to its path and the presses are refused until the other
  channel is registered again (save its config or run its test).
- **Two companies:** the presses of the company whose channel did not register last are refused (the path names a channel of
  the other company). Nothing is acked across companies and nothing of one company reaches the other through Dozor. A token
  is a secret of the company that owns the bot; whoever else holds it can point the bot anywhere without Dozor anyway.

Why not refuse a token that another channel already uses: within a company one bot in several chats is a normal setup and
would break; across companies the check needs a cross-tenant index of bot ids (a migration) and would tell a company that a
bot is used by another one. Binding the path to the company already makes the conflict fail closed.

### Rolling deploy of T-301

- **Buttons.** Workers of T-301 sign under the keyring (`dozor/v1/mac/telegram-callback`, kind bytes `0x11`/`0x12`); buttons
  already sent by T-053 workers carry the old format (`0x01`/`0x02`, a key of `TELEGRAM_CALLBACK_KEYS`). The API verifies the
  new format under every keyring key and the old one only with `TELEGRAM_CALLBACK_KEYS`, while that variable is set (LEGACY,
  verify only). Order: deploy the API (keep `TELEGRAM_CALLBACK_KEYS` as it was), then the workers; an old API cannot verify a
  new button. Remove `TELEGRAM_CALLBACK_KEYS` from the API when the old buttons no longer matter (an old button then answers
  «Кнопка недействительна» and the person acks in the app); a later release deletes the legacy branch of the codec.
- **Webhook secrets.** A company bot registered by a T-053 API has the old secret and gets 401 from a T-301 API until it is
  registered again: save the channel's config or run its test once after the deploy (fail closed; the old derivation is not
  accepted, it is the weakness of I3).
- **Keyring rotation** (`ENCRYPTION_KEY`, keyring.ts): buttons and webhook secrets made under an old key verify until that
  key is removed (step 4). Before removing a key, register every company bot again (save or test), or its presses get 401.

## `GET /api/v1/telegram/problems` (X8 banner)

Chats that refuse messages (written by the worker's Telegram sender), with `queued` and `expires_in_min` for
`NoticeBanner kind="channel"`. Registered since T-300 with the table it reads, `telegram_chat_problems` (migration 0004-05;
deploy it before this API). Members with `view` get `{items}`, at most 100, oldest problem first: `channel_id`, `name`, `problem`,
`since`, `queued` (telegram deliveries of the channel still pending in the outbox) and `expires_in_min` (minutes until the oldest of
them expires, 60 min after its creation or due time; null when none is queued). Only the caller's company (RLS). Company-wide like
`GET /channels` (T-301, T-303 review): a member limited to some environments gets 403 `env_scope_denied` (action `view`, reach `company`,
and again in the handler). The worker marks a row
when the chat refuses and deletes it when the chat takes a message again; a channel deleted takes its row with it.

## Variables (PROVISIONAL, Q-24)

Both optional and independent (T-301):

- `TELEGRAM_WEBHOOK_SECRET` (32..256 of `[A-Za-z0-9_-]`, Q-48): opens `/webhook/shared` only; unset, that path is 401.
- `TELEGRAM_CALLBACK_KEYS` (LEGACY, the list of the T-053 workers): verifies old buttons during the rolling deploy; remove it
  afterwards.

Company bots need neither: the keyring (`ENCRYPTION_KEY`) gives their webhook secrets and the MAC of new buttons.
