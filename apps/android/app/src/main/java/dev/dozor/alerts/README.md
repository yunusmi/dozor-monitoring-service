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

## Whose page is it (T-317)
Since T-314 every FCM page carries `recipient`, the user id of the person paged. `RecipientGuard` compares it with the signed-in
account; a page without a recipient (or with a malformed one), or with nobody signed in, is nobody's here (fails closed):
- **Arrival** (`PageIntake`, `AlertsGraph.onPage`): only a page for the signed-in account is drawn. Any other becomes one fixed
  notice "Войдите в приложение, чтобы ответить на алерт" (Warnings channel, one notice for all such pages, sounds once while it is in
  the shade): no texts, no incident number, no buttons, no full-screen alert, a tap opens the app without an incident, and it closes
  nothing. In a cold process started by a push, while the stored session is still being read, "signed in" is the account of the last
  session start (`AlertPrefs.sessionUser`). Whenever the session turns out signed out, also when a restore finds no stored session
  (SessionManager announces no end then), `AlertsGraph.onSignedOut` ends that record like a sign-out, so later cold starts draw
  nothing of that account (until then, a press still reads the session itself and fails closed).
- A shift reminder (`event: shift_reminder`, a notice without an incident) goes to the D5 "Напоминания о смене" channel, without
  buttons or a full-screen alert; the recipient rule applies to it like to any page.
- **Buttons** (`AlertActionHandler`): the session is read first; a page that is not that account's sends nothing at all, not even
  its own one-time token (which stays unspent), and answers "sign in". The receiver and D1 check before that too.
- **Tap / "Открыть инцидент"**: the intent carries the recipient (`AlertIntents.EXTRA_RECIPIENT`); `IncidentLinks` hands the link to
  the shell only while that account is the session's. A link tapped before the session is known waits for it; a session of another
  account drops it.

## Whose session may act on a page
A page of the signed-in account is answered with its own action token. The signed-in session is used as a fallback only through
`FallbackGuard`: the signed-in account and API origin must equal the owner of the last successful device registration
(`POST /me/devices`), the page must have arrived after that owner registered, and the account must still be the one read at the
start of the press. Anything else answers "sign in" (or "no connection" when the token got no answer) and acts on nothing. A
sign-out or a session of another account also clears the shade, closes D1 and drops a pending incident link.

The registration (`RegistrationSync`) runs one call at a time; each reads its inputs and writes the record inside the lock, and a
call for an account that is no longer the session's, before or after its request, records nothing. So a late answer for the previous
account can never make it the device owner again.

## In which company the session acts (T-415)
Since T-415 every page carries `org_id`, the id of its company (never its name). `IncidentPush.org` / `ActionTarget.org` keep it
(lower-cased, an id only; anything else is none), and it survives the trip through our own extras. `AlertActionHandler` hands it to
`SessionActions.lookup` and `perform`, so the session path sends `X-Dozor-Org` of the page's company, not of the company chosen in
the app (under another company the incident is "not found"). A page without it (a server before T-415) leaves the company to the
session (the chosen one). The token path needs nothing: the server takes the company from the token.
`ContainerSessionActions` hands it to `IncidentsRepository.perform(org = ...)` (the queued action keeps it, `QueuedAction.org`) and
`IncidentsRepository.get(id, org)` (the level lookup, `ApiClient.forCompany`). A press on a page without a company before the company
list of the session is read (a cold start) is queued, not refused, and goes out once a company is known.

## Time of a press
The token request and the level lookup are bounded (3.5 s each). The session step after them (its request, then its offline queue)
is not, by design: a timeout there could drop an action or leave it unknown whether it was queued. The notification receiver holds the
process for 9 s; when the press is still running, the shade says that the answer has not come and the press goes on while the system
keeps the process. If the system kills it first, the incident screen shows what happened.

## FCM (T-373)
- `DozorMessagingService.kt`: the `FirebaseMessagingService`, a shell over `FcmBridge.kt` (pure, JVM-tested). The bridge drops
  what is not a page (no data, topic, oversized, no incident and no text), parses and stamps a page and hands it to
  `AlertsGraph.onPage` ([PushSink]); a token the server would accept goes to `AlertsGraph.onNewPushToken` (stored, then
  `POST /me/devices`). Logs carry a fixed outcome code only. Without the Firebase config file (see the app README) the service is
  never called.
- `PushTokenSource.kt`: every session start also asks FCM for the current token once (`FirebaseMessaging.getInstance().token`), so a
  missed `onNewToken` does not leave the device unregistered. Without Firebase `getInstance` throws `IllegalStateException`: logged as
  a fixed line, nothing is registered, nothing crashes. The demo flavor asks nothing.
- `onDeletedMessages` (FCM dropped pages it held for this phone): a fixed log line only. No hook to mark the incident list stale
  exists in this package; the list refreshes itself every 30 s while shown and on entry.

## Interim choices (owner decides in Q-116)
Each is the current behaviour, kept until the owner answers.

1. **Full-screen intent on Android 14 and Play.** The app declares `USE_FULL_SCREEN_INTENT` and asks for D1 on every critical page.
   Android 14 grants it by default only to calling and alarm apps; otherwise the system shows a heads-up and the setup card links
   to the permission page. Play requires a declaration for this permission.
2. **Alarm stream.** The critical channel plays its sound with `USAGE_ALARM`, so it is heard on a phone set to vibrate.
3. **Actions from the lock screen.** D1 and the notification buttons act without unlocking; the critical notification and D1 show
   the incident texts over the lock screen. Other pages show only "Dozor · INC-N" until unlock. "Открыть инцидент" asks to unlock.
   D1 keeps the screen on for at most 3 minutes, and only while the page has buttons.
4. **Pages after sign-out.** The device stays registered after a sign-out or an expired session (there is no unregister endpoint),
   so the previous account's pages may still arrive. Since T-317 they show only the sign-in notice (nobody is signed in, so they are
   nobody's here) and nothing can be pressed; before T-317 they were shown whole with buttons that worked with the page's own token.
   A sign-out also clears the notifications already in the shade and any pending incident link.
5. **Snooze, not Note.** The third button is Snooze (contract `PUSH_ACTIONS`, acceptance of T-112); the D2 mockup shows "Заметка".
