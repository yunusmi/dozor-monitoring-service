# Push, notification actions, Live Activity (T-103)

> **Written on Windows, never compiled or run.** Expect small compile fixes on the first build on a Mac.

| Path | What |
|---|---|
| `Notifications/Sources` | compiled into the app target `Dozor` |
| `Notifications/Resources` | `Notifications.strings` (ru first, en) |
| `Notifications/Tests` + `LiveActivity/Tests` | target `DozorNotificationsTests` (`Notifications/targets.yml`), hosted by the app |
| `LiveActivity/Shared` | `IncidentActivityAttributes`, pure logic; compiled into the app AND the extension |
| `LiveActivity/App` | `IncidentLiveActivities` (ActivityKit start/update/end), app only |
| `LiveActivity/Extension`, `Resources`, `Info.plist` | widget extension `DozorLiveActivity` (`LiveActivity/targets.yml`) |

## How it works

- **Payload** (`PushPayloadParser`): the `dozor` block of contracts/push `PushData`. Strings or numbers, unknown keys ignored.
  The action token is kept only if it starts with `dz_ack_`, is printable ASCII without spaces and at most 256 characters.
- **Actions** (`PushCategories`): category `INCIDENT` with `ACK` "Беру", `ESCALATE` "Эскалировать" and `SNOOZE` "Отложить 10 мин".
  None of them opens the app or asks the user to unlock. iOS runs them in the background, even after a cold launch.
- **Request** (`PushActionMapper`): `POST /api/v1/incidents/{id}/ack {source: ios}`, `/escalate {expect_level}` (only when the push
  carries `escalation_level`, which is not in the contract yet, see below) and `/snooze {minutes: 10}`. Every request has an Idempotency-Key.
- **Credentials** (`PushActionPerformer`): the action token goes first. If the token gets a 401 (used, expired, or for another incident),
  the app retries with the session's access token and the SAME key. A retryable failure is tried once more and then reported. A definite
  refusal ends the action. If nobody is signed in on the phone, the app never acts. Before the first unlock the Keychain cannot be read,
  so the token goes to the server this device last registered with (`dozor.push.target`).
- **Result**: on success the incident's other notifications are removed, a quiet (passive) confirmation is shown, the Live Activity is
  updated or ended, and an open list refreshes. On failure a time-sensitive notice explains what happened. After "no network" the notice
  offers the actions again with the same key.
- **Device registration** (`PushRegistration`): `POST /api/v1/me/devices {platform: ios, push_token, critical_allowed}`. It runs on
  launch, on activation, on sign-in and when APNs sends a new token. A hash of (account, token, critical flag) stops duplicate calls,
  and the registration is renewed weekly. Failures stay silent, including a 404 while T-305 is not deployed.
- **Live Activity**: starts only in the foreground (a push shown while the app is open, or the tap on a notification). Updates and ends
  happen after an action and on every list load. The countdown uses `Text(timerInterval:)`, and the stale date is the escalation moment.
  At most 3 activities run at once. No remote updates: `pushType` is nil.
- **M7/M8** (`PushOnboardingView`): shown once after sign-in through `.pushOnboarding()`, and again from the profile (`PushSettingsRow`).
  The M8 test alert is a local notification 10 s later: critical when allowed, otherwise time-sensitive.

## Try it on the simulator

1. Build the scheme `Dozor` (debug, local backend `127.0.0.1:3000`). Allow notifications on M7.
2. Save as `incident.apns` (use a real incident id and a token issued by the local worker, or none to test the session fallback):

```json
{
  "Simulator Target Bundle": "dev.dozor.app",
  "aps": {"alert": {"title": "gateway: push API не отвечает", "body": "503 из 3 регионов"}, "category": "INCIDENT",
          "interruption-level": "time-sensitive", "sound": "default", "thread-id": "<incident uuid>"},
  "dozor": {"incident_id": "<incident uuid>", "number": "147", "severity": "critical", "title": "gateway: push API не отвечает",
            "env_id": "<env uuid>", "escalate_at": "<ISO time a few minutes ahead>", "action_token": "dz_ack_..."}
}
```

3. Lock the simulator (Device > Lock) and run `xcrun simctl push booted dev.dozor.app incident.apns`. Long-press the notification and
   tap "Беру". The incident should be acknowledged on the server and the app should not come to the foreground.
4. Open the app with the same push in the foreground: a Live Activity with the countdown should appear on the lock screen.

Tests: `xcodebuild test -project Dozor.xcodeproj -scheme DozorNotifications -destination 'platform=iOS Simulator,name=iPhone 15'`.
