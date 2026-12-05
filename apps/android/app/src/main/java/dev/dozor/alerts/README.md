# dev.dozor.alerts: critical alerts (T-112)

Push pages (FCM data messages, contracts `push/index.ts`), the D2 notification with Ack / Escalate / Snooze, the D1 full-screen
alert, the D5 channels and the in-app setup card on the profile screen.

- `AlertPush.kt`: parsing of the data message. `AlertRouting.kt`: channel, importance, full-screen, buttons.
- `AlertActions.kt`: button to request; the one-time action token first, the signed-in session (with its offline queue) on
  401 `token_invalid` / `token_expired` or no answer. Escalation always carries `expect_level`, or goes through the one-use token alone.
- `AlertNotifier.kt`, `AlertActionReceiver.kt`, `CriticalAlertActivity.kt`, `AlertSetupCard.kt`, `AlertSystem.kt`: the Android side.
- `AlertsGraph.kt`: wiring (`AppContainer.alerts`), `PushEntry` for the push service, the session observer.
- `IncidentLinks.kt`: "open this incident" from an alert; MainActivity offers it, the shell must take it (not wired in the shell yet).

## Not wired yet
- The FCM service: the firebase-messaging dependency waits for the owner (Q-115). `PushEntry.onMessage` / `onNewToken` are the
  entry points; nothing calls them until then, so no push is received and no device is registered.
- `IncidentLinks.pending` is not read by `MainShell` yet: an alert tap opens the app, not the incident.

## Interim choices (owner decides in Q-116)
Each is the current behaviour, kept until the owner answers.

1. **Full-screen intent on Android 14 and Play.** The app declares `USE_FULL_SCREEN_INTENT` and asks for D1 on every critical page.
   Android 14 grants it by default only to calling and alarm apps; otherwise the system shows a heads-up and the setup card links
   to the permission page. Play requires a declaration for this permission.
2. **Alarm stream.** The `critical` channel plays its sound with `USAGE_ALARM`, so it is heard on a phone set to vibrate.
3. **Actions from the lock screen.** D1 and the notification buttons act without unlocking; the critical notification and D1 show
   the incident texts over the lock screen. Other pages show only "Dozor · INC-N" until unlock. "Открыть инцидент" asks to unlock.
4. **Pages after sign-out.** Pushes are still shown after a sign-out or an expired session (the device stays registered; there is
   no unregister endpoint). A sign-out only clears the notifications already in the shade and any pending incident link.
5. **Snooze, not Note.** The third button is Snooze (contract `PUSH_ACTIONS`, acceptance of T-112); the D2 mockup shows "Заметка".
