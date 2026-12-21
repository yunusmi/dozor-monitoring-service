# Push channel (T-054)

APNs critical alerts for iOS, FCM data messages for Android, and one-time action tokens. No dependency: JWTs are signed with
node:crypto, APNs goes over node:http2, FCM over the global fetch.

| File | What |
|---|---|
| `sender.ts` | `PushSender` (a `MessageHandler`): one row = one push contact of a member; every iOS/Android device of the member gets it |
| `payload.ts` | APNs payload and FCM data message from facts (pure) |
| `apns.ts`, `http2.ts` | APNs client (provider JWT ES256 from the .p8 key), answer mapping, HTTP/2 transport |
| `fcm.ts` | FCM HTTP v1 client, service-account JWT RS256 -> OAuth access token, answer mapping |
| `jwt.ts` | ES256 / RS256 signing, PEM keys, the APNs provider token cache (50 min, at most one refresh per 20 min) |
| `config.ts`, `index.ts` | env config (PROVISIONAL Q-17, Q-24), start log line, `createPushChannel` for the composition |

## Rules

- **Levels.** Critical incident with an action -> `interruption-level: critical` and sound `{critical: 1, volume: 1}` on a device with
  `critical_allowed`, `time-sensitive` on one without. Warning, recovery, round_invalid -> `active`, sound `default`, apns-priority 5
  for warnings. FCM: data message, priority HIGH and `channel: critical` for a critical incident, NORMAL otherwise.
- **Action token.** Made per attempt in the transaction that reads the delivery (company row and membership FOR KEY SHARE first):
  `dz_ack_` + 256 random bits, only its SHA-256 in `ack_tokens`, bound to the incident and the member, actions ACK/ESCALATE/SNOOZE,
  `ACK_TOKEN_TTL_MS` = 30 min (INTERIM). No token for a recovery, a resolved incident or a page without an incident.
  The API takes it once (`apps/api/src/modules/push`).
- **Invalid devices.** Only APNs 410 (Unregistered, ExpiredToken) and FCM `UNREGISTERED` -> the device row is deleted in a scope of its
  member (`app.user_id`, the `self` policy of `devices`), only while it still holds the refused token. APNs 400 BadDeviceToken (also
  the answer to a token of the other APNs environment, i.e. a wrong APNS_ENVIRONMENT), DeviceTokenNotForTopic, any other FCM 404 and
  INVALID_ARGUMENT only FAIL the delivery and are logged by reason code: a configuration or payload error of ours must never remove
  every device.
- **Outcome of a row.** Sent when one device took it; retry when one may later (Retry-After honoured); otherwise failed. No device:
  cancelled. A member who left, a contact gone or unverified: cancelled. This instance has no provider for any device of the member
  (APNs only, FCM only): retry, bounded by the attempts and the expiry, since another instance may have the provider (interim rule: all instances of one deployment share the provider config, Q-17/Q-24).
- **Routing fields.** `recipient` (T-314: the user id of the person paged) and `org_id` (T-415: the id of the company of the row,
  stamped by `PushSender.handle` on every page, channel tests included) go in the FCM data of every message and in the APNs `dozor`
  part. The app sends `org_id` as `X-Dozor-Org` when it acts on a page with its session (a page of another company than the chosen
  one). Only the id, never the company name. Not yet in `@dozor/contracts/push` `PushData` (zod strips it; the apps read it as an
  optional field).
- **Logs.** Ids, platforms and reason codes only; never a device token, an action token, a key or a text.

## Channel tests (T-333)

A row of source `channel_test` (../channel-test/payload.ts) is sent by `PushSender` to every iOS/Android device of the person who asked
for the test (`userId`), never to anybody else. Read again in the transaction of the send: the channel still exists and is a push channel
(else cancelled `channel_gone`), the person is still a member (`recipient_gone`), a device exists (`no_device`); devices only of a
provider this instance lacks: retry. No action token, no incident, severity warning (`active`), the fixed text of
../channel-test/push.ts in the person's language, expiring after `CHANNEL_TEST_TTL_MS` (10 min, PARAMETER). An invalid device is
removed like for a page.

## What a client receives for round_invalid

A page without an incident (a round core could not judge). APNs: `aps` (alert, interruption-level, sound) and no `category`, no
`thread-id`, no `dozor`. FCM: a data message with `severity`, `event` (`round_invalid`), `alert_title` and `alert_body` only: no
`incident_id`, `number`, `title`, `env_id`, `action_token` (these are optional in `FcmDataMessage`). Nothing to act on: the app shows the alert text.

## Wiring (done by T-304)

1. `core/payload.ts`: `DELIVERY_CHANNELS` lists `push`.
2. `config.ts`: `NotifierConfig.push`, filled with `pushConfigFromEnv(env)` whenever WORKER_NOTIFIER=on (a `PushConfigError` becomes a
   `ConfigError` with the same message).
3. `worker.ts` `senders()`: `createPushChannel` registers `handlers.push`; the channel closes with the mailer; `logPushStart` runs at start.
4. INTERIM (Q-17/Q-24): all instances of one deployment share the provider configuration. With no provider, worker.ts registers a handler
   that cancels a push delivery at once (reason `push_off`) instead of letting it wait for 60 minutes; an instance with only one provider
   still retries a member whose devices all belong to the other (above).
