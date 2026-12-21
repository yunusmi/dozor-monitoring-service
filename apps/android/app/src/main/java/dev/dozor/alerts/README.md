# dev.dozor.alerts: critical alerts (T-112)

Push pages (FCM data messages, contracts `push/index.ts`), the D2 notification with Ack / Escalate / Snooze, the D1 full-screen
alert, the D5 channels and the in-app setup card on the profile screen.

- `AlertPush.kt`: parsing of the data message; the receive time is stamped on the device, never read from the wire.
- `AlertRouting.kt`: channel, importance, full-screen, buttons. The local channel id (`critical_v1`) is not the wire value `critical`.
- `AlertActions.kt`: button to request; the one-time action token first (spent atomically, at most about 4 s), then the signed-in
  session with its offline queue on 401 `token_invalid` / `token_expired` or no answer. Escalation always carries `expect_level`,
  or goes through the one-use token alone.
- `AlertNotifier.kt`, `AlertActionReceiver.kt`, `CriticalAlertActivity.kt`, `AlertSetupCard.kt`, `AlertSystem.kt`: the Android side.
- `AlertsGraph.kt`: wiring (`AppContainer.alerts`), `PushEntry` for the push service, the session observer, the registration record.
- `IncidentLinks.kt`: "open this incident" from an alert; MainActivity offers it (not while signed out), MainShell opens it once.

## Whose session may act on a page
A page is answered with its own action token. The signed-in session is used as a fallback only through `FallbackGuard`: the
signed-in account and API origin must equal the owner of the last successful device registration (`POST /me/devices`), and the page
must have arrived after that owner registered. Anything else answers "sign in" and acts on nothing. So a page of user A is never
acted on with user B's session on a shared phone. A sign-out or a session of another account also clears the shade, closes D1 and
drops a pending incident link. The server side (the device token moving to the newest user, a recipient id in the push) is T-314.

## FCM (T-373)
- `DozorMessagingService.kt`: the `FirebaseMessagingService`, a shell over `FcmBridge.kt` (pure, JVM-tested). The bridge drops
  what is not a page (no data, topic, oversized, no incident and no text), parses and stamps a page and hands it to
  `AlertsGraph.onPage` ([PushSink]); a token the server would accept goes to `AlertsGraph.onNewPushToken` (stored, then
  `POST /me/devices`). Logs carry a fixed outcome code only. Without the Firebase config file (see the app README) the service is
  never called.

## Interim choices (owner decides in Q-116)
Each is the current behaviour, kept until the owner answers.

1. **Full-screen intent on Android 14 and Play.** The app declares `USE_FULL_SCREEN_INTENT` and asks for D1 on every critical page.
   Android 14 grants it by default only to calling and alarm apps; otherwise the system shows a heads-up and the setup card links
   to the permission page. Play requires a declaration for this permission.
2. **Alarm stream.** The critical channel plays its sound with `USAGE_ALARM`, so it is heard on a phone set to vibrate.
3. **Actions from the lock screen.** D1 and the notification buttons act without unlocking; the critical notification and D1 show
   the incident texts over the lock screen. Other pages show only "Dozor · INC-N" until unlock. "Открыть инцидент" asks to unlock.
   D1 keeps the screen on for at most 3 minutes, and only while the page has buttons.
4. **Pages after sign-out.** Pushes are still shown after a sign-out or an expired session (the device stays registered; there is
   no unregister endpoint). A sign-out clears the notifications already in the shade and any pending incident link; their buttons
   then work only with the page's own token (see "Whose session may act on a page").
5. **Snooze, not Note.** The third button is Snooze (contract `PUSH_ACTIONS`, acceptance of T-112); the D2 mockup shows "Заметка".
