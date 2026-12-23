# Telegram module (T-053, T-301, T-302)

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
  not does not matter (see the rule below). The shared path binds nothing: the shared bot writes only to confirmed chats and
  linked persons (T-372, below), and the button itself is signed for its company.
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

## Linking a Telegram account (T-302): `POST /api/v1/me/telegram/link` and `/start <code>`

`link.ts`; the descriptor is `me.telegram.link` of `@dozor/contracts/me`, the controller `TelegramLinkController` of this module (it
needs the bot settings).

- **Issue.** A signed-in person (account scope) gets `{url, expires_at}`: `https://t.me/<TELEGRAM_BOT_USERNAME>?start=<code>`, the
  shared Dozor bot. 503 `unavailable` unless both `TELEGRAM_BOT_USERNAME` and `TELEGRAM_WEBHOOK_SECRET` are set (the `/start` arrives on
  `/webhook/shared`). The answer is never stored for an Idempotency-Key replay (the code is a bearer credential until used).
- **Code** (`@dozor/crypto/hmac` `signTelegramLinkCode` / `verifyTelegramLinkCode`, keyring label `dozor/v1/mac/telegram-link`): 60
  characters of base64url (Telegram allows 64 of `[A-Za-z0-9_-]`): format byte, person, an 8-byte random link id, expiry (seconds), 128-bit
  MAC. Single-purpose: its own label and domain, so no «Беру» button or webhook secret is a link code and the other way round.
  INTERIM `TELEGRAM_LINK_TTL_MS` = 10 min (owner question of T-302).
- **`/start <code>`** on `/webhook/shared` only, in a private chat of a person: `chat.type` private, `chat.id` = `from.id`, `from.is_bot`
  not true. A group, a bot, a company bot's path, a bare `/start` or any other text are answered with nothing (no reply into a chat whose
  owner is unknown, Q-114) and use nothing up. The code of a channel (T-372, format byte `0x21`, below) is read first: in a group it
  confirms the chat, in a private chat it gets a hint; a link code is never taken for it (format `0x31`).
- **Before the database** the MAC (every keyring key) and the expiry (by the clock of the API; refused exactly at the expiry) are checked:
  a forged or expired code opens no scope.
- **Single use, newest only.** In the account scope of the person of the code (RLS: only that person's rows), the users row
  FOR NO KEY UPDATE serialises two `/start` of one person; the ledger is `account_audit_log` (append only for `dozor_app`, written in the
  same transaction): the code must be the person's newest issue (`me.telegram.link`, object `telegram_link/<link id>`) and have no use
  (`telegram.link` with the same object). A used code: «Ссылка уже использована» (or «уже подключён» to the Telegram account it linked);
  an older code after a newer issue: «заменена более новой». No new table: a dedicated one would need a migration (question of T-302 for the orchestrator).
- **Upsert.** One telegram contact per person (X1 shows one): the row with this Telegram id is refreshed, else the oldest telegram row
  takes the new id (deliveries queued for the person follow the person), else a row is inserted; further telegram rows are deleted.
  `verified_at` = the time of the request; `value` = the Telegram user id (the worker's `USER_CHAT` format).
- **The last account owns a Telegram id** (T-371, owner answer to the T-302 question, 2026-12-20). A /start that links (not a refusal)
  takes the Telegram id from every other Dozor account in the same transaction: a claim row `telegram_claims(user_id, telegram_id)`
  (migration 0004-18, the pattern of `device_claims`) lets this transaction read and delete the `telegram` contacts of exactly that id
  (policies `user_contacts.claim_read/claim_delete`); the claim is deleted before the commit. Its key is the id alone, so two accounts
  linking one Telegram account wait for each other and the later one keeps it. Lock order: the /start claims the new id AND every
  Telegram id the person holds now, sorted, before it deletes or locks any contact row; a contact row of an id is only deleted or locked
  by the holder of that id's claim, so two /start only ever wait on claims, in one order. A crossed swap (A holds T1, B holds T2, T2
  opens A's link while T1 opens B's link) therefore waits instead of deadlocking (claiming only the new id would end in 40P01), and the
  ids swap. A claim that cannot be taken (one left behind) fails closed: 500, nothing changes, the code stays usable. Contacts of other
  channels and other ids are never touched. Rows of before T-371 with one id on several accounts stay until one of them links again;
  until then a chat «Беру» of that Telegram account is refused as ambiguous (`ack.ts`).
  DEPLOY: migration 0004-18 before this API. ROLLBACK: revert the API first, then run the down of 0004-18 (the API of T-371 refuses
  every link without `telegram_claims`; the API before it never touches the table or the policies).
- **Answer.** One `sendMessage` in the webhook answer, into that private chat only (the person just wrote to the bot, so the chat is
  theirs); Russian, English for an English Telegram. `linked` and `already` name the account by its masked e-mail (`maskEmail`: first
  character of the local part and of the domain, the top-level domain: `i***@e***.com`, at most 36 characters), so a person who opened
  somebody else's link sees it; refusals name no account. The worker writes alerts to the linked account with the shared bot (T-372).
- **Audit / logs.** Issue: `me.telegram.link` (source of the session), `after.expires_at`. Use: `telegram.link`, source `telegram`,
  `after.contact_id`, `outcome` (`added`, `replaced`, `refreshed`), `removed_contacts`, `moved_from_accounts` (a count; never which
  accounts). Never the code, never the Telegram id; nothing is logged. Refusals (forged, expired, used, superseded, `needs_company`)
  write nothing. The accounts that lose the id get no audit entry (their audit is out of the caller's scope), like `device_claims`.
- **Letter to the previous account** (T-425, owner answer Q-136). Each account the Telegram id moves away from gets a letter: one
  outbox row of kind `telegram_moved_email` per account, written in the transaction of the link while the claim is held and before
  its contacts are deleted (policy `claim_moved_mail`, migration 0004-22). The row goes under the oldest company of the linking
  account (the outbox is per company; the worker reads only the recipient's account). Payload `{v: 1, userId, locale}` only: no
  Telegram id, no address, and the letter neither names nor masks the account that took the Telegram (T-427).
- **No company** (T-425 security review, fail closed). When another account holds the Telegram id and the linking account has no
  company, no letter can be written, so the id is not moved: the bot answers `needs_company` («сначала создайте компанию или вступите
  в неё»), nothing is written, the id stays with the account that holds it, and the link stays unused. An id nobody else holds links
  without a company as before.

## The chat of a channel on the shared bot (T-372, owner answer to Q-114)

`chat-proof.ts`; descriptors `telegram.chatProof.issue` and `telegram.chatProof.list` of `@dozor/contracts/telegram`, controller
`TelegramChatProofController`. A telegram channel without `bot_token` is written by the shared Dozor bot, and nothing proves that a chat
id typed into it belongs to the company (company A could make the bot post into the group of company B, or into the private chat of
anybody who once started the bot). So the shared bot writes only to a chat in which a one-time code of the channel was posted.

- **Issue.** `POST /api/v1/telegram/chat-proofs {channel_id}` (action `integrations.manage`, admin, the whole company; a member limited to
  some environments: `env_scope_denied`): `{code, start_command, url, expires_at}`. `start_command` = `/start@<TELEGRAM_BOT_USERNAME>
  <code>`, `url` = `https://t.me/<bot>?startgroup=<code>` (Telegram offers to add the bot to a group and posts the command there; in a
  Telegram channel the bot must be an administrator and the command is posted by hand). 404 for a channel the company does not have, 400
  `validation_failed` (`body.channel_id`) for another type or a channel with a bot of its own, 503 `unavailable` unless both
  `TELEGRAM_BOT_USERNAME` and `TELEGRAM_WEBHOOK_SECRET` are set. Never stored for an Idempotency-Key replay. A newer code replaces an
  older one; the chat confirmed before keeps working until the new code confirms another chat. Audited (`telegram.chatProof.issue`,
  `after.chat_proof_expires_at`), never the code.
- **Code.** 60 characters of base64url of 45 bytes: format `0x21`, the company id, the channel id, 12 random bytes. Only
  `sha256("dozor/telegram-chat-proof/v1\0" || bytes)` is stored, in the channel's config (`chat_proof.pending`: `hash`, `expires_at` ms,
  `attempts`), so the code is bound to the company and the channel. INTERIM `CHAT_PROOF_TTL_MS` = 10 min (like the account link),
  `CHAT_PROOF_MAX_ATTEMPTS` = 5. No table, no migration: the config of the channel is the row the proof belongs to.
- **Use.** `/start <code>` or `/start@<TELEGRAM_BOT_USERNAME> <code>` (letter case ignored; `/start@<another bot>` is not ours, and
  without a configured username only the plain form is read; the same for the account link) as a `message` (group, supergroup) or a
  `channel_post` (channel) on `/webhook/shared` only (INTERIM `CHAT_PROOF_CHAT_TYPES`; a company bot's path ignores it). A private chat
  gets a hint («добавьте бота в группу») and uses nothing; a post of a bot, a chat of another kind and anything that is not of the form
  are ignored; a forwarded post (`forward_origin`, `forward_from`, `forward_from_chat`, `forward_sender_name`, `forward_date`, any value)
  and an automatic forward of a linked channel into its discussion group (`is_automatic_forward`) are refused before the database and use
  no attempt: the code must be posted in the chat it confirms. Then in the tenant scope of the
  company of the code: the company FOR KEY SHARE, the channel FOR NO KEY UPDATE (two posts of one code run one after the other), the hash
  compared in constant time, the expiry by the clock of the API (exactly at it: «Код подтверждения устарел», nothing written). A code that
  is not the pending one counts an attempt (audited `telegram.chatProof.refuse`, `attempts`, `voided`) and is not answered; at the limit
  the pending code is voided. The right code is used up and confirms **the chat of the update** (Telegram's id, never a client's):
  `config.chat_id` and `chat_proof.confirmed = {chat_id, at, title, type}` (`title`: Telegram's title of the chat without control,
  format, bidi, zero-width and separator characters, white space made one space, at most 64 code points, else null); in another chat
  `topic_id` is removed (a forum topic of the old chat; audited `topic_cleared`); the X8 banner row of an old chat is deleted (T-363
  rule). Answer: one
  sendMessage into that chat, «Dozor: этот чат подключён к уведомлениям компании «<name>»» (the company name, at most 60 characters), so the
  chat sees whose alerts it will get. Audit `telegram.chatProof.confirm`, actor `system`, source `telegram`, `chat_changed`, `chat_type`;
  never the chat id, the code or the text. Nothing is logged.
- **The rule of the worker.** A channel of the shared bot is written only while `config.chat_id` equals `chat_proof.confirmed.chat_id`
  (worker `notifier/telegram/sender.ts` `channelAddress`, `telegram.chat_unconfirmed` otherwise). The channels API never answers
  `chat_proof` and a request cannot carry it (the contract's config is strict); a PATCH with a config carries the proof over
  (`carryChatProof`): the pending code always, the confirmed chat only while `chat_id` stays, so moving the chat needs a new code. A
  channel that gets a bot of its own keeps no proof.
- **State.** `GET /api/v1/telegram/chat-proofs` (`view`, the whole company): `{items: [{channel_id, confirmed, confirmed_at, chat_title,
  chat_type, code_expires_at}]}` for every telegram channel without a bot of its own (at most 500). Whoever holds a code (a leaked one
  too) can confirm their own chat and so move the channel there: `chat_title` and `chat_type` name the chat that got it, so an admin can
  see it and issue a new code in the right chat. The title is the chat owner's text: shown as text only. `POST /channels/{id}/test` of such a channel
  sends nothing (the API holds no token of the shared bot) and answers `chatUnconfirmed` or `sharedBot`.
- **Migrated group.** When Telegram moves a group to a supergroup (`migrate_to_chat_id`) the update is not followed: the worker's message
  to the old id is refused as `chat_migrated` (X8 banner) and the chat has to be confirmed again with a new code.

## Status page subscriptions on the shared bot (T-381)

`apps/api/src/modules/public/telegram.ts` (`StatusTelegram`, exported by the global public module and injected here as optional).
`POST /public/v1/{page}/subscribe {type: "telegram"}` answers `confirm_url` = `https://t.me/<TELEGRAM_BOT_USERNAME>?start=<code>`;
the code is 60 characters of base64url of 45 bytes: format `0x41`, the company id, the id of a pending subscriber row, 12 random
bytes; only `sha256("dozor/status-telegram-code/v1\0" || bytes)` is stored (the row's `confirm_hash`), INTERIM 10 min.

- **Order on `/webhook/shared`.** The chat proof of a channel (`0x21`) first, then a channel post is left alone, then the status
  subscription (`0x41`), then the account link (`0x31`). A code of another format is `ignored` by the status step and goes on to
  the link, so neither flow takes the other's codes; the link's checks are unchanged.
- **Checks.** Private chat only (v1, no groups): `chat.type` private, `chat.id` = `from.id`, not a bot, not forwarded, a numeric id;
  anything else is answered with nothing and uses nothing. Per chat a limit (`SUBSCRIBE_LIMITS.telegramChat`, PLACEHOLDER 5/h). Then
  in the company's tenant scope: the pending row FOR UPDATE, its hash compared in constant time, the expiry (refused at it), the page's
  subscriptions switch and the cap of subscribers. The chat id written is Telegram's id of the update, never a client's.
- **Answer.** One `sendMessage` into that private chat (RU, EN for an English Telegram, at most 200 characters): subscribed,
  updated (the chat was already subscribed; components replaced), invalid (unknown, used or replaced code), expired, limited, page
  full, unavailable, or changed (every component chosen was removed from the page meanwhile; components removed are dropped from
  the choice, which is never widened to the whole page). The page name is shown without
  control and bidi characters, at most 40 code points. Nothing is logged; no audit (public subscriptions have no actor).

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

Optional and independent (T-301, T-302):

- `TELEGRAM_WEBHOOK_SECRET` (32..256 of `[A-Za-z0-9_-]`, Q-48): opens `/webhook/shared` only; unset, that path is 401.
- `TELEGRAM_CALLBACK_KEYS` (LEGACY, the list of the T-053 workers): verifies old buttons during the rolling deploy; remove it
  afterwards.
- `TELEGRAM_BOT_USERNAME` (T-302; the shared bot's username without `@`, 5..32 of `[A-Za-z0-9_]` ending in `bot`): the bot of the link
  of `me.telegram.link`; unset, or without `TELEGRAM_WEBHOOK_SECRET`, that route answers 503.

Company bots need neither: the keyring (`ENCRYPTION_KEY`) gives their webhook secrets and the MAC of new buttons.
