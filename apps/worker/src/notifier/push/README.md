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
  (APNs only, FCM only): retry, bounded by the attempts and the expiry, since another instance may have the provider.
- **Logs.** Ids, platforms and reason codes only; never a device token, an action token, a key or a text.

## Wiring (outside the owns of T-054; to be applied by the owner of worker.ts / payload.ts)

1. `core/payload.ts`: `export const DELIVERY_CHANNELS = ['email', 'webhook', 'push'] as const;`
2. `config.ts`: `readonly push: PushConfig` in `NotifierConfig`, filled with `pushConfigFromEnv(env)` (a `PushConfigError` becomes a
   `ConfigError` with the same message) whenever WORKER_NOTIFIER=on.
3. `worker.ts` `senders()`: `const push = createPushChannel(config.push, { app: app(), logger: deps.logger }); if (push !== null) handlers.push = push.sender;`
   keep `push` for shutdown (`await push.close()` with the mailer), and call `logPushStart(config.push, logger)` at start.
