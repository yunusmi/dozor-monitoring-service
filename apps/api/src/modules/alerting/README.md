# Alerting module (T-061)

API.md "Дежурства, правила, уведомления": notification channels and their test, the routes matrix, message templates, personal
notification rules, alert rules and the daily digest. Contracts: `@dozor/contracts/{channels,routes,templates,me,alerting,digest}`.

| Route | Action (role) | Where |
|---|---|---|
| `GET /channels` | view (viewer, company) | channels.controller.ts |
| `POST /channels`, `PATCH /channels/{id}` | integrations.manage (admin, company) | channels.controller.ts |
| `POST /channels/{id}/test` | integrations.manage (admin) | channels.controller.ts, channel-test.ts |
| `GET/PUT /routes` | view / integrations.manage (admin, Q-54) | documents.controller.ts |
| `GET/PUT /templates/{event}/{channel}` | view / integrations.manage (admin, Q-54) | documents.controller.ts |
| `GET/PUT /me/notification-rules` | org.leave (viewer, reach `self`, INTERIM: T-311) | documents.controller.ts |
| `GET/PUT /integrations` | view / integrations.manage (admin) | contract only, **no server** (T-311: needs a table and an owner answer) |
| `GET/PUT /alert-rules` | rules.view / rules.manage (engineer, environments) | rules.controller.ts |
| `GET/PUT /digest` | view / org.settings (admin, Q-54) | rules.controller.ts |

Every write is audited and runs in the transaction of the request. Every write but `PATCH /channels/{id}` locks the company row FOR NO
KEY UPDATE first (store.ts `lockCompany`); `PATCH /channels/{id}` locks only the channel row FOR NO KEY UPDATE (`findChannel(...,
'no_key_update')`), and the secrets a sent config names FOR SHARE. `DELETE /channels/{id}` takes the company row, then the channel FOR
UPDATE (it is deleted).

## What is live and what waits

| Part | State |
|---|---|
| channels, routes, templates, personal rules | live (registered, integration tests) |
| channel test of a webhook | live (real POST, SSRF-safe) |
| setWebhook of a company Telegram bot on create, config change and test | live when an https PUBLIC_URL is set (secrets from the keyring, T-301) |
| alert rules, digest | live (T-339): tables of T-310, SQL store, integration tests (rules.integration.ts); the engine applies the rules |
| secrets usage.ts `channelUses` counting the webhook and telegram channels that name a secret | live (T-177, T-370): delete, rename, retype refused with 409 naming them |
| personal rules of env-limited members | live (T-311): the routes name the `self` action of core, see below |
| `/me/shift` | live in the oncall module (T-311) |
| `/integrations` | contract only (T-311): no table to keep the switches (a migration) and no integration exists yet (owner question) |
| test of a shared-bot telegram channel | nothing is sent; the answer says whether the chat is confirmed (T-311, T-372) |
| test of a company-bot telegram, email and push channel | live (T-333): the bot's message from the API, email from the API to members' verified sign-in emails, push through the outbox to the caller's phones (worker notifier/channel-test); integration tests |
| default template text | live (T-334): a never-saved template answers the built-in default of core in the caller's language |

Personal rules (T-311): `user_rules` rows are the caller's own and name nothing of the company, so a member limited to some environments
keeps them too. The contract names `org.leave`, the one action of reach `self` in core (any valid scope passes, nothing of the company is
shown or changed); a dedicated core action for personal settings should replace it (follow-up). The handler reads and writes only
`user_id` = the caller, as before.

## Channels

- A secret is a reference (`hmac_secret`, `bot_token`), never a value. On save (channels.ts): the secret exists, is of type
  `password` or `token`, has a value; for `hmac_secret` EVERY stored value passes `webhookSecretProblem` (the worker signs with the
  value of the incident's environment and never sends unsigned). The secret row is locked FOR SHARE, so a rotation waits and then
  sees the channel (usage.ts of the secrets module counts webhook and telegram channels, below).
- The audit log keeps id, name, type, enabled, the names of the referenced secrets and the keys of the config: no URL (it may carry a
  token), no chat id, no address.
- A webhook URL (Slack, Discord, Teams incoming webhooks) is a bearer credential. The answer keeps the contract shape, but `config.url`
  is whole only for a caller who has `integrations.manage` (`can` of core RBAC on the member; a token or any non-member never does).
  Everyone else (viewer, engineer) reads `scheme://host/…` (`maskedUrl`, channels.ts; user info, path, query and
  fragment cut; only `http:` and `https:` show a host: any other scheme, a URL without a host, a host longer than a DNS name (253) or
  anything that is not a URL shows `…`). Same rule in the list and in the answer of PATCH/POST (`channelAnswer(row, reveal)`);
  the audit log never holds the URL. Only `config.url` is masked: other members of the config (chat id, addresses) are not (not asked;
  personal data, open). The channel routes take a person only (USER auth), so an API token gets 401; `revealsUrls(null)` would mask
  for it anyway. An Idempotency-Key replay of a create runs after the role check of the request (app/pipeline.ts): a caller who lost
  `integrations.manage` since gets 403, never the stored answer with the whole URL (integration test).
- A telegram channel without `bot_token` uses the shared Dozor bot, which writes only to a chat confirmed with a one-time code (T-372,
  telegram module README). The proof lives in the config (`chat_proof`, server-owned): never answered (`channelAnswer`), never accepted
  from a request (the contract's config is strict); a PATCH with a config carries it over, the confirmed chat only while `chat_id` stays
  (`carryChatProof` of telegram/chat-proof.ts).
- A `bot_token` secret is refused on create and PATCH (`validation_failed`, field `body.config.bot_token.secret`) unless EVERY stored
  value has the BotFather form (`BOT_TOKEN` of telegram.ts): otherwise setWebhook would fail silently after the commit.
- The test of a webhook uses the cloud probe settings of the checks module (`cloudProbeSettings`, checks/probe.ts, not a copy):
  the host is resolved through `CLOUD_PROBE_RESOLVERS` (never the resolver of the API machine; egress UDP/TCP 53 to them) and
  `CLOUD_PROBE_DENY_CIDRS` is refused; production does not start without that deny list (checks/README.md, T-355).

### Test (INTERIM)

Step 1 reads the channel and the value it signs/sends with (default value, else that of the first environment by id); step 2 runs
with no transaction (app/probe-steps.ts, caps `channels.test`: 4 per process, 2 per company, 1 per caller, 10 s, PLACEHOLDER);
nothing is written but the outbox row of a push test (the contract: not audited, not idempotent).

- webhook: one POST through the HTTP checker of `@dozor/checkers` (public addresses only, https, no redirects), headers
  `X-Dozor-Event: test`, `X-Dozor-Delivery: dozor-test-<uuid>`, `X-Dozor-Signature` over an EMPTY body (the checker sends no body).
  The ports are those of the worker's deliveries (T-450, `webhook-ports.ts`): `NOTIFIER_WEBHOOK_PORTS`, the same syntax and default
  (`any`, or a list such as `443, 8000-8100`; a malformed value stops the API as it stops the worker). A refused address answers
  `webhookRefusal` of those ports, which names them (exactly `443`: the sentence of before T-450). A webhook the worker may reach over
  plain http (NOTIFIER_WEBHOOK_SCHEMES) or that NOTIFIER_WEBHOOK_DENY_CIDRS keeps from the worker is still judged by the https-only,
  CLOUD_PROBE_DENY_CIDRS rules of the test.
- telegram of the shared Dozor bot (no `bot_token`, T-372): `{ok: false, error: TEST_ERRORS.chatUnconfirmed}` until a code of the channel
  was posted in its chat (telegram module README, "The chat of a channel on the shared bot"), then `TEST_ERRORS.sharedBot`. Nothing is
  sent: the API holds no token of the shared bot.
- telegram of a company bot (T-333): its webhook is registered first, then the bot sends the fixed `TELEGRAM_TEST_TEXT` (Russian, like
  every company channel, T-264) to the saved chat and topic (`sendTelegramTest`: one sendMessage to https://api.telegram.org, the
  token checked against the BotFather form first, no redirects, nothing logged). A chat not of the worker's form answers
  `chatMalformed`; Telegram's answer becomes `botRefused` (401, 404), `chatRefused` (400, 403), `telegramBusy` (429) or
  `telegramUnreachable`. Without a webhook configuration (`pendingTelegramBots`) the message is still sent: it needs the token only.
- email (T-333): step 1 reads the addresses of the channel that are, without case, the verified sign-in email (`users.email_verified_at`)
  of a current member of the company (`memberSignInAddresses`); any other address never gets a test (an admin may save any address,
  a test must not mail strangers). Step 2 mails the fixed `EMAIL_TEST_TEXT` to each, one after the other (the process mailer is shared
  with the sign-in mail), within the 10 s. PARAMETER `TEST_COOLDOWN.cooldownMs` = 60 s per channel (shared with Telegram), in the memory of the process
  (`TestCooldown`, monotonic clock, bounded, fails closed; with N processes up to N tests, as every limit of Q-72), claimed before the
  first send and kept whatever the outcome. Answers: `emailNoMember` (nothing sent, no cooldown taken), `mailOff` (no SMTP_URL),
  `cooldown`, `mailFailed` (refused or no answer), `emailSomeSkipped` (the members got it, the other addresses did not: `ok: false`,
  so the web shows why), `mailBusy` (no send of the share free within the 10 s: nothing sent, no cooldown taken), else `ok: true`.
  The single email test accepts an optional `?event=critical` (any NotificationEvent). The API reads the saved template or the
  caller's default as in templates.get inside step 1 and renders the editor's sample incident in UTC. The HTML follows the fixed
  test notice. The subject and plain text stay fixed. A missing or invalid template (including an unsaved digest) or an event for
  another channel type returns 400 before dispatch. Without an event, the single and bulk tests still use the fixed notice alone.
  The share (T-446): all channel tests of the process together hold at most `CHANNEL_TEST_MAIL_SLOTS` sends of the mailer (default 1
  of its 8, mail/shares.ts), a test holds one from its first letter to its last. So the e-mail channels of one test of every channel
  (`POST /channels/test`, up to 4 at once) take turns on that one send: each waits in a list of at most 16 within its own 10 s, and
  one still waiting then answers `mailBusy` while the others are sent.
- push (T-333): a push channel has no address, so a test goes to the CALLER's own iOS and Android devices. Step 1 (`queuePushTest`)
  takes the company row FOR KEY SHARE and the channel FOR NO KEY UPDATE (two tests of one channel are serialised), answers
  `pushNoDevice` when the caller has none, `cooldown` when a test row of the same channel and caller is younger than
  `PUSH_TEST.cooldownMs` (60 s; read from the newest `scanRows` = 1000 outbox rows of the company, bounded), and otherwise writes one
  outbox row `{v: 1, source: 'channel_test', channel: 'push', channelId, userId}` (kind notify, 3 attempts) and answers `ok: true`
  (queued). The worker's push sender reads the channel and the membership again when it sends (apps/worker/src/notifier/channel-test).
  Deploy order: the worker first (an older worker fails such a row as unreadable: that test is lost), then the API.
- a company bot whose registration fails answers why instead (`telegramRegisterError`, T-316): `TEST_ERRORS.botRefused` when Telegram
  refused the token (4xx), `TEST_ERRORS.botUnreachable` when it did not answer, answered 5xx or not `ok: true`. The sentences are
  English, like every `error` of this file; the web shows them as the reason (a Russian copy belongs to the web, not here).

### Telegram company bots (telegram.ts)

After the COMMIT of a create or a config change of a channel with `bot_token`, and before every test of it, `HttpTelegramBots`
sends `setWebhook` to https://api.telegram.org/bot<token>/setWebhook with `url = <PUBLIC_URL>/api/v1/telegram/webhook/<channelId>`,
`secret_token = telegramWebhookSecret(keyring, channelId)` (T-301, `@dozor/crypto/hmac`, keyring label
`dozor/v1/mac/telegram-webhook`; the one call is `channelSecret`; no longer derived from TELEGRAM_WEBHOOK_SECRET) and `allowed_updates = ["callback_query","message"]`. The token is checked against the BotFather form before
it becomes a part of the path; redirects are refused; nothing of the request or the answer is logged (a failure after create is logged
as `alerting.telegram_webhook_not_registered` with the channel id and one of `refused` / `unreachable`).

ASSUMPTION: PUBLIC_URL (auth/settings.ts, the origin of the web app) is also the public origin of the API, as the mobile pairing
already assumes (`server` of the QR payload). Without PUBLIC_URL, or with an http one (Telegram takes
https webhooks only) the registrar is `pendingTelegramBots`: nothing is registered. A separate API origin setting, if wanted, is a
change of telegramBotsFromEnv only. The registrar is made on the keyring of the API (module.ts, a factory on KEYRING).

After the deploy of T-301 a bot registered by a T-053 API has the old secret and gets 401 until it is registered again: save the
channel's config or run its test once. The same applies before a keyring key is removed (keyring.ts step 4). One bot token on several
channels: see the telegram module README ("One bot token on several channels").

## Routes, templates, personal rules

- Routes: the whole matrix, channels of the company only, a repeated pair refused; only the difference is written.
- Templates: `normaliseTemplate` (CRLF/CR to LF, the same function as the worker's) then core `validateTemplate`; a webhook takes no
  template (`params.channel` refused).
- A template never saved (T-334, templates.ts) answers `updated_at: null` and, as `body`, core `defaultTemplate(event, channel, locale)`:
  the built-in words the worker sends (core notify/builtin.ts, one source) as an N5 template, in the language of the caller
  (`users.locale`, exactly `en` is English, anything else Russian; DECISIONS T-264). The editor therefore starts from the built-in
  text. Webhook and digest have no default: `body: ""`. A saved template is answered as stored, with its `updated_at`.
- A saved default renders like the built-in text with two known differences the template language cannot express: the start is
  given by the `datetime` filter in the zone of the company (`2026-12-05 11:00`) instead of an ISO instant in UTC, and a blank title
  stays blank instead of the fallback title ("без названия" / "untitled"). The email subject and the push title are never templated.
- Personal rules: core `validateUserRule` with the Q-52 limits (10 steps, 3600 s; `PERSONAL_LIMITS`, the worker's values), one rule
  per severity. Stored as the worker reads them: `steps [{channel, delay_s}]`, `quiet_hours {from, to[, timezone]}`. The worker
  ignores `quiet_hours.timezone` (it uses the zone of the person).

## Alert rules and digest (T-310 tables, T-339)

rules.ts holds the logic (threshold validation, overrides, canChange over before and after); rules.http.test.ts runs it with an
in-memory store, rules.integration.ts against the database. `RulesController` is registered with `sqlSettingsStore()`.

- T-468: a limited member reads defaults and overrides of their live environments. PUT replaces only that visible subset, rejects
  explicit references to hidden environments and changes to defaults, and returns the same projection. The audit keeps the full state.
- An override's `env_id` is lower-cased before anything compares it (`normaliseRules`, as `requestedRoutes` does with channel ids):
  the contract takes a uuid in either case, the database answers lower case. Two overrides of one environment that differ only by case
  are refused (`body.overrides.<i>.env_id`).
- The incident engine reads `alert_rules` and `alert_rule_overrides` itself (apps/worker/src/incidents/alert-rules.ts): flap_n,
  flap_m, min_locations and the cooldowns are in effect per environment from the next round; the lifecycle fields and the thresholds
  are stored and answered but not read by the janitor and the result evaluation yet (see the worker README).

The migration as T-310 was asked to write it (the shape is fixed):

```js
// packages/database/migrations/0003-NN-alert-rules-digest.cjs
const { NOW, migration, rls, tenantPolicy } = require('../config/migration.cjs');
const orgId = (t) => `org_id uuid NOT NULL CONSTRAINT ${t}_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE`;
const doc = (c, t) => `CONSTRAINT ${t}_${c}_check CHECK (jsonb_typeof(${c}) = 'object' AND octet_length(${c}::text) <= 65536)`;
module.exports = migration(__filename, {
  up: [
    `CREATE TABLE public.alert_rules (
       ${orgId('alert_rules')}, defaults jsonb NOT NULL ${doc('defaults', 'alert_rules')}, updated_at ${NOW},
       CONSTRAINT alert_rules_pkey PRIMARY KEY (org_id));
     CREATE TRIGGER alert_rules_touch BEFORE UPDATE ON public.alert_rules FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('alert_rules')} ${tenantPolicy('alert_rules')}
     GRANT SELECT, INSERT (org_id, defaults), UPDATE (defaults) ON public.alert_rules TO dozor_app;`,
    `CREATE TABLE public.alert_rule_overrides (
       ${orgId('alert_rule_overrides')}, env_id uuid NOT NULL, rules jsonb NOT NULL ${doc('rules', 'alert_rule_overrides')}, updated_at ${NOW},
       CONSTRAINT alert_rule_overrides_pkey PRIMARY KEY (org_id, env_id),
       CONSTRAINT alert_rule_overrides_env_fkey FOREIGN KEY (org_id, env_id) REFERENCES public.environments (org_id, id) ON DELETE CASCADE);
     CREATE TRIGGER alert_rule_overrides_touch BEFORE UPDATE ON public.alert_rule_overrides FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('alert_rule_overrides')} ${tenantPolicy('alert_rule_overrides')}
     GRANT SELECT, INSERT (org_id, env_id, rules), UPDATE (rules), DELETE ON public.alert_rule_overrides TO dozor_app;`,
    `CREATE TABLE public.digest_settings (
       ${orgId('digest_settings')}, enabled boolean NOT NULL,
       send_time text NOT NULL CONSTRAINT digest_settings_time_check CHECK (send_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
       timezone text NOT NULL CONSTRAINT digest_settings_timezone_check CHECK (length(timezone) BETWEEN 1 AND 64),
       sections text[] NOT NULL CONSTRAINT digest_settings_sections_check CHECK (cardinality(sections) <= 20),
       enabled_at timestamptz(3), updated_at ${NOW},
       CONSTRAINT digest_settings_pkey PRIMARY KEY (org_id));
     CREATE TRIGGER digest_settings_touch BEFORE UPDATE ON public.digest_settings FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
     ${rls('digest_settings')} ${tenantPolicy('digest_settings')}
     GRANT SELECT, INSERT (org_id, enabled, send_time, timezone, sections, enabled_at), UPDATE (enabled, send_time, timezone, sections, enabled_at)
       ON public.digest_settings TO dozor_app;`,
  ],
  down: ['DROP TABLE public.digest_settings, public.alert_rule_overrides, public.alert_rules;'],
});
```

The digest has no sender yet (a follow-up of the worker).

## Secrets that channels name (T-177, T-370)

Done in the secrets module (`secrets/usage.ts` `channelUses`, see its README). It reads `channelsNamingSecret` (store.ts): the webhook
channels whose `hmac_secret` and the telegram channels whose `bot_token` names the secret, the first few by name and the count of each
kind, in one statement that never selects a config. While any channel names a secret, its deletion, rename and retype answer `409
conflict` naming the channels, and a value written under the name must fit them (16..256 bytes for a webhook, the BotFather form for
a bot). `webhookChannelsSigningWith` (the count of webhooks only) stays for its existing callers.
