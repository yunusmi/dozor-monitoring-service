# Dozor for Android

Native app (Kotlin, Jetpack Compose, Material 3). T-110 is the foundation: design tokens, API client, auth
(email + password, email code, TOTP and backup-code second factor, sign-out), the app shell with bottom navigation.
T-111 adds the incidents tab: the list (D3), one incident with its bottom sheet of actions (D4), the escalation
countdown and the offline action queue. T-113 adds the Services, On call and Profile tabs and the D6 home-screen widgets (see
"Services, on call, profile, widgets (T-113)" below).

Demo code never ships in release: the `live` flavor contains no `FakeAuthSource` (it exists only in `src/demo`).
`AppContainer` gets its source and token store from the flavor-specific `SourceFactory`.

> **First compiled in T-373 (2026-12-21, Windows, JDK 21 of Android Studio, Gradle 8.13):** `:app:assembleDemoDebug` builds and
> `:app:testDemoDebugUnitTest` passes. Nothing has run on an emulator or a device yet, and no release build was tried, so the
> runtime risks listed in "What was never compiled" below still stand.

## Requirements

- Android Studio (current stable; it brings its own JDK 17+, use it as the Gradle JDK).
- Android SDK Platform 36 and build tools 36.0.0 (Studio offers to install them on first sync).
- Gradle 8.13 or newer (needed by AGP 8.13). Studio downloads it once the wrapper exists, see below.
- An emulator (API 26+; API 34 or 35 is the best default) or a device.

## Gradle wrapper

The wrapper **jar is not committed** (`gradle/wrapper/gradle-wrapper.jar` is git-ignored), but `gradle/wrapper/gradle-wrapper.properties` is (Gradle 8.13, bin). Create the missing scripts and the jar once:

1. Easiest: open the `apps/android` folder in Android Studio. If the wrapper is missing, Studio asks to use a Gradle
   distribution or create one; choose "Gradle 8.13" (or newer 8.x) and let it sync.
2. Or from a terminal, with any Gradle 8.13+ installed (`brew install gradle` on a Mac):

   ```sh
   cd apps/android
   gradle wrapper --gradle-version 8.13
   ```

   This writes `gradlew`, `gradlew.bat`, `gradle/wrapper/gradle-wrapper.properties` and the jar. Commit the two scripts and
   the `.properties` file only if the owner decides the repo should carry them (the jar stays out).

All commands below use `./gradlew`; with a system Gradle replace it by `gradle`.

## Open, sync, run

1. Android Studio: File > Open > `apps/android`.
2. Wait for "Gradle sync". If it fails, read "What the owner must check first" at the end of this file.
3. Pick a build variant (Build > Select Build Variant): `liveDebug` (talks to the local backend) or `demoDebug` (fake
   data, no backend, no network). Start with `demoDebug`.
4. Create an emulator (Device Manager, a Pixel with API 34/35) and press Run. Or from a terminal:

   ```sh
   ./gradlew :app:installDemoDebug      # fake backend; sign in with anna@acme.test / "correct horse battery"
   ./gradlew :app:installLiveDebug      # local backend
   ```

   Demo accounts (shown on the sign-in screen of the demo flavor): `anna@acme.test` signs straight in,
   `boris@acme.test` asks for the second factor (TOTP `654321`, backup code `demo-backup-0001`), a new email can sign up
   (email code `123456`).

## Local backend (debug builds)

The `debug` build type talks **only** to a local backend: `http://10.0.2.2:3000` by default (`10.0.2.2` is the host
machine as seen from the Android emulator). Change the port with a Gradle property, either in `apps/android/gradle.properties`
or in `~/.gradle/gradle.properties`:

```
dozor.debugApiBaseUrl=http://10.0.2.2:4000
```

The build refuses any other value (the script checks it), and `ApiConfig.local` refuses any other host at runtime.
Cleartext HTTP is allowed only for `10.0.2.2`, by `app/src/debug/res/xml/network_security_config.xml`. The file in
`app/src/main/res/xml/` (used by release) allows no cleartext at all. A release uses only
`https://app.dozor.run` for both region values. For a self-hosted build pin a single DNS name at build time with
`-Pdozor.releaseHost=monitor.example.com` (HTTPS on 443). Use separate signing keys for a different server and a fresh install
so that stored account data cannot cross installations. A single destination hides the region picker. Existing accounts keep their region keys and a scanned QR cannot change the destination.

## Push (FCM, T-373)

Pages arrive as FCM data messages (owner approved `firebase-messaging` through the Firebase BoM and the Google services Gradle
plugin, Q-115). `alerts/DozorMessagingService.kt` is a thin shell: `alerts/FcmBridge.kt` decides everything and hands a page to the
T-112 alerts package (`AlertsGraph.onPage`) and a new token to its device registration (`AlertsGraph.onNewPushToken`, then
`POST /me/devices` for the signed-in account, or at the next sign-in).

**The Firebase config file is never committed.** `google-services.json` is git-ignored here (`apps/android/.gitignore`) and the
build works without it: the Google services plugin is applied only when the file exists, so a build without it has no Firebase
resources, Firebase is not initialised at start, the service is never called and no push arrives (everything else works).

To receive pushes (owner step, once per Firebase project):

1. Firebase console > the project of the deployment (the one whose service account the worker uses for FCM HTTP v1) >
   Project settings > Add app > Android. Register the package names you build: `dev.dozor.app` (liveRelease), `dev.dozor.app.debug`
   (liveDebug) and, if wanted, `dev.dozor.app.demo.debug` (demoDebug; its pushes go to nobody, the demo has no backend).
2. Download the config file and put it at `apps/android/app/google-services.json` (all variants; the committed
   `google-services.json.example` next to it shows the shape, every value in it is a placeholder), or at
   `apps/android/app/src/<flavor or variant>/google-services.json` for one variant only. A variant without a matching file builds
   with a warning and gets no push (`missingGoogleServicesStrategy = WARN`).
3. Rebuild. The file holds no server secret (API key and project ids of the app), but keep it out of git anyway: it is per
   deployment and the repository is shared.

A debug build talks only to the local backend, so its token is registered there; the local worker needs FCM credentials of the
same Firebase project to send to it.

What the bridge drops (nothing is shown, one log line with a fixed code, never a value from the message): a message without data
(notification messages, e.g. a test from the Firebase console), a topic message (the app subscribes to none), more than 32 keys or
4096 characters, and data that is no Dozor page (no incident and no text). A page whose incident fields are broken is still shown,
as text without buttons; a malformed action token is dropped (no buttons). Unknown keys are ignored. An `event` the app does not
know is still shown: a page must reach the person. A token the server would refuse (`^[A-Za-z0-9_:\-.]{20,4096}$`) is neither
stored nor sent.

`compileSdk` is 36 with build tools 36.0.0 (the SDK installed on the build machine); `targetSdk` stays 35.

## Unit tests

```sh
cd apps/android
./gradlew test                            # all variants
./gradlew :app:testLiveDebugUnitTest      # shared tests only (the fake is not compiled in live)
./gradlew :app:testDemoDebugUnitTest      # shared tests + the fake source and session manager tests (src/testDemo)
```

JUnit 4 only (no Android runtime needed). T-373 adds `FcmBridgeTest` (what reaches the alerts package, what is dropped, bounds
exactly at the limit, log lines without message content, the token through the real `AlertsGraph` to `POST /me/devices`). T-111 adds: `OfflineQueueTest` (owner binding, late writes, idempotency keys,
bound, rejection reported once, attempt cap, age cap, FIFO per incident, classification), `CountdownTest` (rounding,
format, the injectable clock, ages), `IncidentMappingTest` (wire to types, unknown enum values, paths, bodies, the
`android` action source, 2xx with a garbage body, the Q-40 action rules), and in `testDemo` `IncidentsRepositoryTest`
(send or queue, same key on retry, enqueue behind, refusal returned at once) plus the new session manager tests (observer,
region of the revoke, a really concurrent refresh). `OkHttpTransportTest` is `@Ignore`d (see the T-110 notes below). What the T-110 tests cover: API error mapping (`ErrorMapperTest`), the API client
(`ApiClientTest`: idempotency keys, refresh on 401, timeouts, oversize, malformed answers), the base URL rules
(`ApiConfigTest`), token storage and its encryption wrapper (`SessionCodecTest`), the session manager (refresh,
sign-out), validation rules (`AuthValidationTest`), the fake source (`FakeAuthSourceTest`), the HTTP auth source
(`HttpAuthSourceTest`), log redaction, the OkHttp transport size cap (an interceptor stands in for the socket, no MockWebServer), FLAG_SECURE counting, the network-security files and RU/EN string parity
(`NetworkSecurityConfigTest`).

## Layout

```
app/src/main/java/dev/dozor/
  core/design    tokens (Color, Type, Theme), shared components
  core/api       ApiConfig (region -> base URL), ApiClient, HttpTransport (OkHttp), models, error mapping
  core/storage   TokenStore, SecretBox, SessionCodec, EncryptedTokenStore (DataStore + Tink + Keystore)
  core/log       Redactor, DozorLog
  auth           AuthSource (+ HttpAuthSource, FakeAuthSource), SessionManager, validation, view models, screens
  services       M3/M4: ServicesSource (+ Http), view model, list and detail screens, health states
  oncall         schedules, the pure rules (OnCallLogic), java.time formatting (OnCallTime), view model, screen, swap sheet
  profile        /me: ProfileSource (+ Http), validation, ViewerProfile, view model, screen; T-395: notification rules
                 (wire, switch mapping, editor), Telegram link, M8 test alert
  widgets        D6: WidgetStore (data per session owner), WidgetSink, RemoteViews renderers and AppWidgetProviders
  core/session   CompositeSessionObserver (company + names + queue + viewer + widgets follow one session)
  core/company   T-394: CompanyRoutes (which calls carry X-Dozor-Org), CompanySource (+ Http; FakeCompanySource in src/demo),
                 CompanyStore (choice, picker state, lost membership, scope generation), MemberDirectory (names), choice store
  core/offline   T-397: OfflineCache (saved lists, scoped by account and company), FileOfflineStorage, OfflineStatus and
                 OfflineTime (what the banner says), StaleBanner (the X8 banner); the snapshot types live next to each list
  incidents      D3/D4 screens and view models, IncidentsRepository (send or queue), HttpIncidentsSource, Countdown,
                 QueueSessionObserver; incidents/queue: OfflineQueue, QueuedAction, FileQueueStorage
  shell          DozorApp (root, M7/M8 onboarding), MainShell (top bar, bottom navigation, tabs), PermissionsScreen (M7)
  AppContainer, DozorApplication, MainActivity
app/src/main/res        strings (values = Russian, values-en = English), Phosphor icons, Inter font
app/src/debug/res/xml   debug-only network security config
app/src/demo            demo flavor only: FakeAuthSource, FakeIncidentsSource, FakeServicesSource, FakeOnCallSource, FakeProfileSource, DemoHint, SourceFactory (fakes + in-memory tokens), demo strings
app/src/live            live flavor only: SourceFactory (HTTP source + Keystore tokens), empty DemoHint
app/src/test            shared unit tests
app/src/testDemo        unit tests that need the fakes (FakeAuthSourceTest, SessionManagerTest, IncidentsRepositoryTest, FakeOnCallSourceTest, FakeServicesSourceTest, FakeProfileSourceTest)
```

## Design notes

- Tokens: `core/design/Color.kt` (dark base, light = inverted scales), `Type.kt` (Inter, weights 400/500), `Theme.kt`
  (radii 4/8/14, spacing at 0.7x, 64dp top bar, 64x32 nav indicator). Light and dark follow the system setting.
- Layout: forms and placeholders are capped at 480dp wide and scroll, so they work from small phones to large ones,
  tablets and landscape. Text uses `sp` and follows the system font scale.
- Strings: `values/` is Russian (the default), `values-en/` English, same keys. A unit test keeps the key sets equal.
- Icons: Phosphor Icons 2.1 (regular, MIT), converted to vector drawables (`res/drawable/ph_*.xml`). Font: Inter
  (variable, SIL OFL) in `res/font/inter.ttf`.
- Secrets: tokens are stored through DataStore, encrypted with Tink AES-256-GCM, whose keyset is wrapped by an Android
  Keystore key. Backups are off (`allowBackup=false`, empty `data_extraction_rules`). Models that hold secrets override
  `toString`; `Redactor` masks tokens, passwords, codes and `otpauth://` URLs in anything that is logged; request and
  response bodies are never logged.
- FLAG_SECURE: `auth/SecureWindow.kt`, used by the two-factor setup screens (TOTP secret, backup codes).

## Assumptions about the API

The contracts (`packages/contracts`) do not describe everything the app needs. These are guesses, all in one place
(`core/api/ApiConfig.kt`, `ApiPaths`) and `HttpAuthSource`; each is marked `ASSUMPTION` in the code.

1. `POST /api/v1/auth/refresh` with `{refresh_token}` answers `{tokens: {access_token, refresh_token, expires_in}}`
   (`user` optional). The refresh token is rotated: the new one replaces the old.
2. `POST /api/v1/auth/logout` with `{refresh_token}` answers 204. The refresh token is the credential; no Bearer is sent, because the local tokens are already deleted when the revoke runs (sign-out clears locally first, then revokes on an app-wide scope, with the refresh token that is current at that moment).
3. Mobile clients receive `tokens` in the body of `verify-email`, `login` (when no MFA) and `mfa`. The contract says so
   ("Mobile clients get tokens in the body; the web client gets a cookie"), but not how the server tells the two apart.
   The app sends `X-Dozor-Client: android/<version>` on every request (unknown headers are ignored by a server that
   does not read it). If the server needs another marker, change `ApiClient.headers`.
4. The second factor posts `{ticket, code}` or `{ticket, backup_code}` as in the contract (API.md shows no ticket).
5. `Idempotency-Key` (a random UUID) is sent on every POST, PUT, PATCH and DELETE, including the auth calls. The server
   does not store those responses (`storeResponse: false`), so a repeated key only de-duplicates.
6. A 401 on an authenticated call refreshes once and re-sends once, with the same idempotency key. Any 4xx answer of the refresh call except 429 ends the session; a network failure, 5xx or 429 keeps it and the user sees "no connection" or "try later", not "session expired".
7. The access token lifetime is `expires_in` seconds; the app refreshes when fewer than 30 seconds remain.
8. Error bodies are `{error: {code, message, field?}}`; unknown codes fall back to the HTTP status.
9. Sign-up answers 2xx and sends the email code; there is no "resend code" endpoint in the contracts (the web screens
   assume `POST /auth/verify-email/resend`), so the app has no resend button yet.

## Incidents (T-111)

Contracts: `packages/contracts/src/incidents`. All paths are under `/api/v1/incidents`; `ApiPaths.incident(id, suffix)` refuses any id
that is not `[A-Za-z0-9-]{1,64}`. Assumptions (each is a guess to check against the real API):

1. `GET /incidents` takes one `status`, so the "Open" chip is two queries (triggered, acknowledged; first 100 of each) merged newest
   first, with no cursor. "Mine" is `assignee=<my user id>`, "All" has no filter; both page with `cursor` (50 per page).
2. `GET /incidents/{id}`: the first page of events (up to 200, oldest first); `events_next_cursor` is not followed yet.
3. A `note` event keeps its text in `data.text` (the contract calls `data` an opaque payload).
4. The contract has no names, only ids: "taken by you" is `acked_by == my user id`; someone else's is just "taken".
5. `ack` sends `{source: "android"}`; `escalate` and `resolve` send no body; `snooze` sends `{minutes}` (1..1440, the sheet offers 15, 30,
   60, 240, 1440); `note` sends `{text}` (1..4000) to `/notes`. The answers are ignored on purpose: a 2xx is success, so a body the app
   cannot read never looks like a failure. The screen re-reads the incident afterwards.
6. Only a TRIGGERED incident with `escalate_at` shows the countdown. The countdown uses this phone's clock against the server's
   `escalate_at`, so a skewed phone clock shifts it; at zero it says "escalating now" and the server stays the authority.
7. Q-40 (decisions log): an acknowledged incident can still be escalated by hand (the sheet offers "Escalate now" for any open
   incident); snooze mutes only the non-critical notifications of that person, which the sheet says in its hint. Both are enforced by
   the server; the app only offers the actions (`IncidentRules.available`).
8. Not in this task: "update the status page" and "call for help" of the D4 sheet (they need a status-page state picker and the
   on-call directory), pagination of events, the incident search of D3.

### Offline queue

`incidents/queue/OfflineQueue.kt`, one file `files/dozor_action_queue.json` (app-private, no secrets: ids, kinds, minutes, note text).

- Owner: `QueueOwner(region, userId)`, set by `QueueSessionObserver` from `SessionManager` (a new `SessionObserver`: `started` on sign-in
  and restore, `ended` on sign-out and on a dead refresh token). A file of another owner is deleted on load. `close()` clears memory and
  file, cannot be cancelled, and bumps a generation: a send that was in flight when the user signed out finds a different generation under
  the lock and writes nothing, so a late result never revives the queue.
- Sending: `IncidentsRepository.perform` sends at once; a transient failure (no connection, 429, 5xx) queues the SAME action with the SAME
  `Idempotency-Key`; a refusal (403, 404, 409, 422, ...) is returned to the screen at once and not queued. If the incident already has
  queued actions the new one is queued behind them even when online (FIFO per incident). A background retry (15 s, doubling to 2 min)
  runs while anything is queued, and a successful list or detail load flushes it at once.
- Flush: head of each incident first; a transient failure holds back only that incident. 2xx with an unreadable body counts as sent. A 401-type
  error stops the flush and keeps the queue (the session owner closes it).
- Caps: 50 actions (a full queue refuses and the screen says so); 8 failed sends with a server answer per action; no-answer failures (offline)
  do not count but an action older than 24 h is dropped as stale.
- Dropped actions (refused, too many attempts, stale) are listed once in a dialog with the note text, so a lost note can be copied.
- Review round: an action remembers the session generation it started in (`OfflineQueue.session()`); `enqueue(action, expectedGeneration)`
  refuses it after a sign-out or an account change, so a late send never lands in the next user's queue. Actions of one incident run
  one at a time (per-incident mutex). A 408 is transient. A 401-type answer ends the queue only when the session is really over
  (`sessionActive`); otherwise it counts as an attempt for that action. `kick()` runs one loop (atomic flag) and re-checks after it
  releases the flag; "connection is back" hints respect the backoff. On close the file is deleted, or overwritten with an empty
  snapshot if deleting fails. The file is decoded action by action: an unreadable one is skipped and reported once. The note draft
  lives in the view model and is cleared only when the note was sent or queued. View models drop their data when the session
  generation moves (sign-out), so nothing of the old user stays in memory.
- No connectivity callback: it needs `ACCESS_NETWORK_STATE`, and the manifest belongs to another task. The retry timer stands in.

## Services, on call, profile, widgets (T-113)

Contracts: `packages/contracts/src/{services,environments,oncall,me}`. Read models are tolerant (every field but the id has a
default, enums are strings mapped with a safe fallback, unknown keys ignored); a segment whose times cannot be read is dropped.
Assumptions, each a guess to check against the real API:

1. Services tab: `GET /environments` for the pills, then `GET /services?env=<id>&limit=200` (up to 5 pages by `next_cursor`) and
   `GET /services/graph?env=<id>` for the state of each service (`ServiceState` lives on graph nodes only). If only the graph call
   fails the list still shows, every state "no data". An unknown state is "no data", never healthy. The service screen (M4) is
   reduced to what the contracts give: addresses per environment and dependencies (unconfirmed edges marked, Q-39). T-396 adds
   the checks, "Проверить сейчас" and "Тишина 1 ч" (see "Service screen M4 (T-396)" below).
2. On call tab: `GET /schedules`, then `GET /schedules/{id}/timeline?from=now-1h&to=now+28d` (ISO UTC, whole seconds). The server
   decides who is on call (Q-32 `anchor_date` plus the ISO `handoff_dow`; Q-40 never both layers, a vacation does not shift the
   rotation, nobody on call alerts the company admins; Q-44 newer override wins). The app only presents it: neighbours of one layer
   with the same person are merged, the same person in both layers is shown once (defensive), and "nobody" shows the reason and
   says that the administrators are alerted.
3. Times are shown in the schedule zone with its UTC offset and, when it reads differently, a second line in the viewer's zone
   (`OnCallTime`, java.time, the offset is taken at the instant, so a clock change is right; unknown zone names fall back to UTC).
   The viewer's zone is the profile zone (`ViewerProfile`, so an edit applies at once), else the one stored at sign-in.
4. Names: since T-394 the live source names people from `GET /orgs/{org}/members` of the current company (`MemberDirectory`, see
   "Company" below); the viewer is still "You", and a person the list does not know (or a failed read) is "Member abcd" (short id).
   The demo fake has its own names.
5. Swap (M6): `POST /schedules/{id}/swap-requests` with `{to_user_id, starts_at, ends_at}` (exactly the contract); the sheet offers
   my next five shifts and the other members of the layers; the answer is ignored (a 2xx is success). Accepting a request is for
   the other person's device; there is no list of swap requests in the contracts.
6. Profile (Q-62): `GET /me` (knows `mfa_enabled`), `PATCH /me` with only the changed keys (`name`, `timezone`, `locale`; never a
   null, the contract rejects one). Language is the account's (emails, notifications, and the `Accept-Language` header once known);
   the app itself follows the device language. Time zone is picked from the JDK's region zones (searchable). The form keeps what was
   typed until a save succeeds. The session store (`StoredSession`) is not updated by a profile edit (the auth package belongs to
   another task): after a restart the profile screen reads `GET /me` again and `ViewerProfile` is refilled from it.
7. Not here: sessions list and revoke, device registration, the pairing code (notification rules: T-395, below).
8. The company switcher, the picker and the "Company · Role" line of the header are part of T-394 (see "Company" below).

## Service screen M4 (T-396)

Code: `services/ServiceChecks.kt` (wire, rules), `ServiceDetailViewModel.kt` (state changes in `ServiceDetailLogic`),
`ServiceDetailScreen.kt`. The screen has its own view model, keyed in the shell by user, company, service and the environment of
the list, and reset on the scope generation. Every call names the company the screen was opened in (`ApiClient.forCompany`).
Layout as the mockup: the header with "Падает 1 из 4", the checks, then the two buttons at the bottom. The addresses and
dependencies of T-113 stay below the checks.
T-398 adds the 24 h chart: `GET /checks/{id}/results?env=&from=&to=&step=1h` of the charted check (the first row, or the row
tapped), 24 hourly bars (p95 of the hour, else its average; a failing hour in the accent), "p95" from `stats.p95_ms` and the
uptime of the window rounded down. D4 gets the root-check sparkline (`step=1m`, 30 min, ending at the resolution once resolved)
and "Обновить статус-страницу" (`POST /incidents/{id}/status-page {state, message}`; engineer+ with every environment only;
never queued offline, and a retry without a clear answer resends the same key). On call: "В календарь" (`ACTION_INSERT` on
`CalendarContract.Events`, else an `.ics` share).

- **Checks:** `GET /services/{id}/checks?env=<environment of the list>`.
  - A row shows its target: "GET /api" for HTTP, as in the mockup; the other kinds follow the web list (`host:port`, a schedule, ...).
  - The value is the p95 of the last 24 h (`stats.p95_ms`).
  - A check whose last hourly bar (`stats.recent`) is `down` is outlined and says "сбой". No HTTP status is shown, the API serves none.
  - Failing checks come first; otherwise the server's order is kept.
  - Rows without a usable id are dropped, at most 1000 are read, and an answer that is not a list is `malformed_response`.
- **"Тишина 1 ч":** `POST /maintenance` with exactly the keys of the contract.
  - The body: `title` "Тишина с телефона (1 ч)", `starts_at` now in whole seconds, `ends_at` an hour later, `service_ids` [the
    service], `message` "", `suppress_alerts` true.
  - A window has no environment, so it silences every environment; the confirmation says so.
  - After loading, `GET /maintenance?from=now&to=now` (first page, 200) tells whether a non-repeating, alert-suppressing window of
    the service is open. If one is, the screen says "Приглушено до 10:41" and the button is disabled. A failed read changes nothing.
  - The window is timed by the phone's clock (the API takes the times it is sent):
    - A phone that runs ahead starts the window later than the press.
    - A phone that runs behind ends it earlier: the window silences less than the hour it promised. A phone more than an hour
      behind creates a window that is already over and silences nothing.
    - "Приглушено до" and the confirmation show the end that was sent.
- **"Проверить сейчас":** `POST /checks/{id}/run`, shown only for checks with an `agent:<uuid>` location. Cloud-only checks and
  heartbeats are never offered: the API answers 409 for them, because the cloud runs on its own grid.
  - None runnable: hidden. One: the button runs it. Several: a bottom sheet asks which (owner decision).
  - The answer `{runs[{agent_id, outcome}]}` gives "sent to the agent", or "sent to 1 of 2 agents".
  - A 2xx the app cannot read still counts as sent.
  - 409 `invalid_state` says that the agent is offline or does not have the check; 429 says to wait a few seconds.
- **Who sees the buttons.** These are the server rules, and the server decides again.
  - Silence (`maintenance.manage`): engineer, admin or owner, with `env_scope` null. A member limited to some environments is
    refused by the API (`env_scope_denied`).
  - Run now (`checks.manage` on the check): engineer or above. A limited member must cover every environment of the check: its
    `env_ids`, or with null every environment of its service.
    - The app cannot check this beforehand: the API shows a limited reader only the environments in its scope, both of the check and
      of the service. So a check that also runs in an environment out of scope looks covered.
    - The button stays, and the server's `env_scope_denied` is shown as "Нет прав на одно из окружений проверки".
    - The client check is only a pre-filter. It hides the button only when what the app sees already names an environment out of
      scope, or cannot be read.
  - A role or a scope the app cannot read hides both (owner decision). A person who sees neither button gets a one-line note.
  - **Known limitation (accepted):** the API leaves archived environments out of the run-now rule. If the app is shown one, it can
    hide the button for a limited member who could run the check.
  - `env_scope` is read from `GET /me/orgs` into `Company.envScope`:
    - `null`: every environment;
    - a list: only those environments (an empty list: none);
    - absent, malformed, or over 100: unknown.
- **Outcome.** The same rule as the M5 switches.
  - An answered 4xx (not 408, not `idempotency_in_progress`), or a local refusal before sending (a malformed id), is a refusal:
    the reason is shown.
  - Anything else (no connection, timeout, 5xx) may have been applied. The screen says so and reads the checks and the window
    again; the text does not claim that the re-read worked.
  - **Retries never double an action** (review fix, as iOS `ServiceDetailStore.silence`). An attempt without a definite answer keeps
    its frozen body and its `Idempotency-Key` (`PendingSilence`, `PendingRun` in the state; decisions in `ServiceDetailLogic`).
    - "Тишина 1 ч": the next press resends the same window and key while the window has not ended (exactly at its end a new hour
      starts, with a new key). The confirmation names the frozen end (`proposedEnd`).
    - "Проверить сейчас": the next press of the same check resends its key. Another check gets a new key.
    - The attempt is dropped on success and on a definite refusal: the next press is a new action with a new key.
  - One action runs at a time.
  - A press is refused locally when the checks are not loaded or were read in another scope generation. An answer that arrives
    after the scope moved is dropped.
- **Icons:** `ph_play` and `ph_bell_slash` were written from the Phosphor 2.1 regular paths, not copied from an export. Compare
  them with the export when convenient.
- **Demo:** the gateway has the mockup's four endpoints, one failing, two of them through an agent (the picker shows). The
  databases have one agent check, and the cron services have a heartbeat (no run button). Silence windows are kept in memory.
  Both demo companies have every environment.

Tests:
- `test/.../services/ServiceChecksTest`: the wire, targets, bounds exactly at the limit, window boundaries, the silence body, the
  role and scope rules, the run button, refusal or "may have been applied", and the state changes.
- `HttpServiceActionsTest`: paths, the opened company's header while another is current, keys, unreadable 2xx, nothing sent for a
  bad id.
- `test/.../core/company/EnvScopeTest`.
- `testDemo/.../services/FakeServicesSourceTest`.

The view model itself is not unit-tested (no `kotlinx-coroutines-test`, see below). Nothing has run on an emulator yet.

## Company: X-Dozor-Org, picker, names and role (T-394)

The API runs company routes for the company named by `X-Dozor-Org` when the path has no `{org}` (Q-46, T-374; without it they answer
`validation_failed`). Code: `core/company`.

- **Which requests carry it:** `CompanyRoutes.carriesHeader` follows the web client's `isAccountPath` rules.
  - Account routes never carry it: sign-in and everything under `/auth`, `/invites`, `/heartbeat` and `/telegram/webhook`, plus
    `POST /orgs`, `/me` and `/me/{orgs,sessions,mfa,devices,pairing-code,password,telegram}`.
  - `/me/shift`, `/me/notification-rules` and `/me/swap-requests` are company routes and carry it.
  - `/orgs/{org}...` names the company in its path and carries nothing.
- **When the header is read:** `ApiClient` reads the company once per request, so the re-send after a refresh keeps it.
- **No company:** a company route without a company is refused locally (`validation_failed` on the header) and nothing is sent.
- **Clients without a company provider:** the client of an alert's action token has none and names no company. The server takes
  the company from the token.
- **Choosing the company:** `CompanyStore` (a `SessionObserver`) reads `GET /me/orgs` at every session start: at most 200,
  `truncated` is not shown (product decision).
  - The stored choice is used if the company is still in the list.
  - With exactly one company, it is chosen automatically.
  - With several and no valid choice, a full-screen picker opens before any company screen.
  - With none, the company tabs show "no company yet" and ask the server nothing.
  - A failed first read shows a retry. A failed re-read keeps the chosen company, because offline is not a lost membership.
- **Where the choice is kept:** one slot in the settings preferences: `region|userId`, the id and the name of the company. It
  survives a sign-out, and another account never reads it.
- **Switching company:** Profile shows "Компания · Сменить" when there are several.
- **Lost membership:** the API answers `not_found` for a company the caller is not in (never `forbidden`). When a list call
  (incidents, environments, schedules, services) gets it, the store re-reads `/me/orgs`. Re-reads run one at a time, at most every
  10 s, and also happen on every entry into the shell. If the chosen company is gone:
  - the choice is dropped;
  - a dialog says "you are no longer a member of «X»";
  - the store resolves again (the only company left, or the picker).
- **No data across companies:** `CompanyStore.generation` moves on sign-in, sign-out, a switch and a lost company.
  - The incident, services and on-call view models reset on it and their keys include the company id.
  - The shell is keyed by the company, so tabs and open screens start afresh.
  - The profile follows the session only.
  - Leaving a company wipes the widget data of the session (`onLeft`).
  - Answers that arrive late for an older session or an older read are dropped.
- **Offline queue:** a queued action keeps the company it was taken in (`QueuedAction.org`) and is sent there after a switch, so
  it is not lost to a "not found" under another company.
  - Files written before T-394 have no company. Such an action goes out with the current company, and waits (not counted as an
    attempt) while no company is known yet.
  - A stored company id that is not a plain id is refused and reported, never sent elsewhere.
- **Alerts of another company (T-415):** every push names its company (`org_id`, the id only). A session-path Ack, Escalate or
  Snooze on a page, and the level lookup before an escalation, carry that company's `X-Dozor-Org`, not the chosen one
  (`IncidentsRepository.perform(org = ...)`, `get(id, org)`); a queued action keeps it. A page without it (a server before
  T-415) uses the chosen company. A press on such a page before `/me/orgs` has answered (a cold start) is queued, not refused,
  and goes out once a company is known. The token path names no company: the server takes it from the token.
- **Names:** `MemberDirectory` reads `GET /orgs/{org}/members` once per company (5 min cache, keyed by the company, cleared with
  the session). The name is used, else the email.
  - On call names people (M6).
  - The incident list says "ведёт Аня К." for an incident someone else took (D3).
  - A failed read means no names, never a failed tab.
- **Profile header (M5):** the name, then "Company · Role", then the email.
- **Demo:** `FakeCompanySource` (two companies, so the picker shows). The other fakes ignore the company, so a switch shows the
  same demo data.

**Known risk (T-415): alert actions taken through the session.** A push carries no company id, so an action on an alert taken
through the session goes out with the company currently chosen. A page of another company, or a press before the company list is
read, is then refused, and the user is told to open the app. The action-token path is not affected, because the server takes the
company from the token. T-415 adds the company id to pushes.

Not covered by tests: the screens (Compose) and the view models (they need `kotlinx-coroutines-test`, see below). The rules under
them are tested in `test/.../core/company`, `incidents/CompanyScopeTest`, `oncall/OnCallNamesTest` and
`testDemo/.../core/company/FakeCompanySourceTest`.

## Offline: saved lists and the "Нет связи" banner (T-397)

BUSINESS_LOGIC: "Мобильное приложение без сети: показывает кэш с временем, действия ставятся в очередь"; README of the handoff and
mockup X8: the banner "Нет связи · данные на HH:MM" with "Повторить". iOS keeps the list in memory only (its persistent cache is a
follow-up there), so Android is the first with a cache that survives a restart.

- **What is saved** (`core/offline/OfflineCache`, one file per list in `files/dozor_offline/`, app-private):
  - Incidents (D3): the first page of each chip (Open, Mine, All), at most 200 rows, and the names of the people who took them.
  - Services (M3): the environment pills, the environment shown and its services, at most 1000. The services keep their
    environment ids and dependencies (the M4 screen shows them), never the base URLs.
  - On call: the schedules, the one shown, its shifts (the window the screen read, at most 2000) and the names of its people.
  - Nothing else: no tokens, no secret values, no timeline, no checks. Every file names its account (`region|userId`) and company.
- **Scope.** The cache follows `CompanyStore`:
  - a session start adopts the account (any other account's files go);
  - a chosen company is entered (any other company's files go) before the scope generation moves;
  - a sign-out, a dead session, a company switch, a lost company and "no company any more" wipe everything.
  A read or a write carries a ticket taken when the load started; a ticket of an older scope is refused, so a late answer never lands
  in the next scope. A file that names another scope is never shown.
- **Fresh wins.** A list shows its saved data only until this run's first answer; a saved list that arrives after an answer is
  dropped. An older answer never replaces a newer saved one. Saved environments and schedules are asked again on the next refresh.
- **Bounds** (no limits in the handoff; explicit parameters of `OfflineCache`):
  - age 24 h (`DEFAULT_MAX_AGE_MILLIS`, the same as the offline queue's): an older list is deleted when it is read, never shown;
  - size 512 KiB per list (`DEFAULT_MAX_BYTES`): a bigger list is not written, and the older one of that list is deleted (it would be
    staler than what the server just said); a bigger file is never read;
  - a list saved more than 5 minutes "in the future" (the phone's clock moved back) is not trusted.
  - A damaged file, or one of another format version, counts as absent and is deleted. A file that cannot be deleted is overwritten
    with nothing readable.
- **Encryption at rest.** No extra layer. The files are in `filesDir`, which Android keeps in credential-encrypted storage (file-based
  encryption, mandatory since Android 10; on Android 7-9 it depends on the device), and backups are off. That matches iOS, whose queue
  file relies on the system data protection (`completeUntilFirstUserAuthentication`) and no app-level encryption. The content is what
  the person sees on screen; the tokens stay in the Keystore-wrapped store.
- **The banner** (`StaleBanner`, above the list, also on D4): wifi-slash, the text and "Повторить".
  - "Нет связи · данные на 09:32": the last refresh got no answer (`NETWORK`, `TIMEOUT`).
  - "Не удалось обновить · данные на 09:32": the server answered an error.
  - "Данные на 09:32 · обновляем": saved data of an earlier run while the first refresh is on its way (no retry button).
  - The time is the time of the data shown, in the phone's zone. Data of another day shows the short date too ("21.12.2026 09:32").
  - The incident list adds the mockup's hint "Подтверждение инцидента сохранится и уйдёт, когда появится сеть." The second sentence
    of the mockup (alerts keep coming to Telegram and email) is left out: it depends on the person's rules and may be false.
  - The lists refresh every 30 s (on call 60 s) while shown, so the banner goes away by itself when the connection is back. No
    connectivity callback was added (no `ACCESS_NETWORK_STATE`).
- **Actions on a saved incident.** D4 cannot be read without a connection. When the incident is in the list on screen, its row stands
  in (`IncidentDetailFallback`): tags, title, countdown and the actions, no timeline ("История инцидента загрузится, когда появится
  сеть"). Its actions go through `IncidentsRepository.perform`, the same path as always: sent, or queued by the T-111 queue. Only "no
  connection" falls back; an answer of the server (not found, forbidden) is shown as it is, and an incident already loaded is never
  replaced by the row. An escalation from a saved row sends the level of the row; a stale level pages nobody (server rule).
- **A restart without a connection.** `GET /me/orgs` cannot be read then. If this account chose a company on this phone before, it is
  used unconfirmed (`CompanyState.Ready.confirmed = false`): role and scope are unknown (role-gated buttons stay hidden), there is no
  switcher, and the shell re-reads the companies every 15 s until the server confirms it (nothing on screen moves) or says it is gone
  (the lost-company dialog, and its saved lists are wiped). Only "no connection" falls back; any answer of the server shows the
  usual failure screen. Without a stored choice the failure screen shows as before.
- **Wiring.** `AppContainer` passes `offline = OfflineCache(FileOfflineStorage(File(app.filesDir, "dozor_offline")))` to the
  company store. `CompanyStore`'s default is a cache that keeps nothing (tests, previews).
- **Icon.** `res/drawable/ph_wifi_slash.xml`, the regular path of the local `@phosphor-icons/react` 2.1.10 package.

Tests: `test/.../core/offline/OfflineCacheTest` (scope, tickets after a wipe or a switch, age and size exactly at the bound, older
answers, damaged and foreign files, the file storage), `OfflineStatusTest` (banner kinds, the time label across midnight and zones),
`core/company/CompanyStoreOfflineTest` (adopt, enter, wipe on sign-out, switch, lost and no company; the offline restart with the
last choice, confirmed later or lost), `incidents/IncidentsCacheTest` (rows, names, bounds, the D4 stand-in), `services/ServicesCacheTest`
(no base URL ever written), `oncall/OnCallCacheTest`. The view models are not unit-tested (no `kotlinx-coroutines-test`); their
rules (fresh wins, the stand-in) are in the tested objects. Nothing has run on an emulator yet.

## Profile switches, Telegram, permissions and test alert (T-395: M5, M7, M8)

**M5 switches.** These are the personal rules of the current company: `GET/PUT /me/notification-rules`, a company route, so it
carries `X-Dozor-Org`. Code: `profile/NotificationRules.kt`, `NotificationRulesViewModel.kt`.
- The view model is keyed by user and company, and it resets on the scope generation.
- With no company, a note is shown instead.
- The mapping is all in `NotificationSwitchMapping` (owner decision: parity with iOS `NotificationToggles`):
  - Critical / Warning: a rule of that severity exists.
  - "Только в мою смену": `only_on_shift` on every rule.
  - "Тихие часы": `quiet_hours` on every rule except Critical. On sets 00:00-08:00 in the profile time zone; the label shows the
    window the rules share.
  - "Recovery": the optional top-level `recovery` field of T-392. It is shown only when the GET answer has it, and sent only with
    its own switch, because an absent key keeps the stored choice.
- **Known risk (owner question):** while the worker's interim policy of T-221 (`withoutRule: all_verified_contacts`) holds, a
  person with no rule for a severity gets every verified contact at once. Switching Critical or Warning "off" therefore means
  "all contacts", not "silence".
- **Wire format.** It is built by hand (`NotificationRulesWire`).
  - Read side: a rule the app cannot read fully (missing steps, a bound broken, a wrong type) makes the whole answer
    `malformed_response`. A PUT replaces the document, so writing back a partial list would delete rules.
  - Write side: exactly the keys of `UserRulesBody`. `quiet_hours` is sent as an explicit null.
  - Unknown keys inside a rule are not echoed back.
- **Saving.** The switch moves at once and the PUT sends the whole document.
  - **Which company.** GET and PUT name the company of the view model (`ApiClient.forCompany`), never "the current company":
    `CompanyStore` switches its current id before the scope generation moves, so a tap in between would otherwise replace the
    new company's rules with the old one's. The document also remembers its scope generation; a switch after it moved sends nothing.
  - **Outcome.** Only an answered 4xx (not 408, not `idempotency_in_progress`) is a refusal: the switch goes back and the error
    is shown. Anything else (no connection, timeout, 5xx, an unreadable answer) may have been applied, so the document is dropped
    and read again, and the screen says "the change may have been saved, the rules were loaded again". A failed re-read leaves no
    switches, only a retry, so no switch is ever built on a stale document.
  - One save at a time: the switches are disabled while one runs.
  - Each switch press gets a new `Idempotency-Key`.
  - Switching off and on again on the same screen restores the old steps.

**M5 Telegram and server rows.**
- "Telegram · Подключить" asks for `POST /me/telegram/link` (an account route) and opens the link at once with `ACTION_VIEW`.
- Only `https://t.me/<name 1-64>?start=<[A-Za-z0-9_-] 1-100>` (at most 200 characters) is accepted (`TelegramLinks`).
- The link is a credential: never shown, logged or stored. `toString` hides it, and it lives in the view model state only until the
  screen opens it.
- 503 `unavailable` says that Telegram is not set up on this server. The demo fake answers so, unless a URL is set in a test.
- The app cannot know whether Telegram is already linked, because no endpoint says so. The row always offers "Подключить".
- "Сервер" shows the host of the session's API, for example `app.dozor.run` or `10.0.2.2:3000`.

**M7, step 2 of 3 after sign-in.** Shown once per account and region on this phone (`OnboardingStore`, app-private preferences
`dozor_onboarding`), after the company is resolved and before the shell.
- Two cards:
  - Critical alerts: notifications, the critical channel, its Do Not Disturb bypass and, on Android 14, the full-screen alert.
  - Notifications: the Android 13 runtime permission.
- The mockup's "Календарь" row is left out (owner decision).
- The main button fixes the next missing item: the runtime permission first, then the system page of the channel or of full-screen
  intents. It becomes "Дальше" once everything is allowed.
- Battery optimization stays with the profile's D5 card.
- "Позже" and Back skip the rest. Leaving M7 in any way marks it seen.

**M8 test alert.** A local notification on the critical channel (`critical_v1`), 10 s after the screen opens (owner decision, as on
iOS: no endpoint pages oneself). It tests the channel, its sound and the Do Not Disturb bypass on this phone, not delivery through
FCM, and it shows no full-screen D1.
- It runs after M7 and from the profile card "Отправить себе".
- How it is posted:
  - A 250 ms ticker posts it while the phone is awake.
  - An `ELAPSED_REALTIME_WAKEUP` alarm with a listener (no receiver, no permission) wakes a phone that slept after locking.
    Whichever comes first posts, once.
  - The notification has its own tag, so it never replaces a page.
- The checklist is read from the phone:
  - "locked": the keyguard is up or the screen is off;
  - "Do Not Disturb": the interruption filter, which needs no permission;
  - the alert: waiting, posted, or not shown (notifications off or channel muted, checked just before posting).

Tests: `test/.../profile/NotificationRulesTest` (wire, mapping, editor, HTTP paths and headers), `TelegramAndTestAlertTest`,
`test/.../shell/OnboardingTest`, `testDemo/.../profile/FakeProfileSourceTest`, `core/ApiClientTest` (the new `put`). The screens and
the view models themselves are not unit-tested (no `kotlinx-coroutines-test`); their state changes live in `RulesEditor` and
`TestAlertLogic`, which are tested. Not run on an emulator yet.

### Widgets (D6) and the manifest

Plain `RemoteViews` and `AppWidgetProvider`, no Glance, no new dependency. Three widgets: status ("15 of 16 healthy", 16 bars, the
worst open incident), on call ("in 2 days", the next shift), and a "take the open incident" tile (it opens the app; an action from
a widget would need a session outside the app). A widget never calls the API: it draws what the app stored after its last
successful load (`WidgetStore`, app-private preferences, no secrets). The store belongs to the session: sign-in adopts the user,
sign-out wipes it and redraws the widgets, a late write for anybody else is refused, an older answer never replaces a newer one.
`updatePeriodMillis` is 30 minutes so relative times ("in 2 days") are redrawn without the app. Light and dark follow the system.

The three receivers are registered in `AndroidManifest.xml` with `android:exported="true"` (the system sends `APPWIDGET_UPDATE`
to a provider from outside the app, so `false` would block updates), an intent filter with that one action only, and the
`android.appwidget.provider` meta-data pointing at `res/xml/widget_*_info.xml`. No permission was added.

Review fixes: the bar views are `ImageView` (a plain `View` cannot be inflated by RemoteViews); relative times round like the mockup
("in 2 days", plurals in both languages, "soon" under a minute); the on-call line is `пт 10:00` (the offset only when the schedule
zone differs from the phone's); the take tile uses `ph_hand` (a stroke outline on the Phosphor grid, not the exact export); the
on-call widget looks at every schedule that lists the user; an acknowledge on the detail screen refreshes the incident widget data
(`IncidentsListViewModel.refreshWidgets`); the info files have `previewLayout`.

### View-model tests (not written)

`ServicesViewModel`, `OnCallViewModel`, `ProfileViewModel` and the incident view models use `viewModelScope`, which needs
`Dispatchers.Main`; testing them needs `kotlinx-coroutines-test` (not in the version catalog, a new dependency). Cases to add once it
is approved: a failed schedule switch shows the error and not "nobody"; a save cancels an older GET; the generation reset wipes the
state; the widget publish for a user in two schedules; `ensureLoaded` after a sign-out. The pure rules under them are tested.

### Session-owned state

`ServicesViewModel`, `OnCallViewModel` and `ProfileViewModel` listen to `IncidentsRepository.sessionGeneration` (the queue's
generation, bumped on every sign-in and sign-out) and reset when it moves; a load that was in flight publishes nothing to the
widgets when the generation moved. `ViewerProfile` and `WidgetStore` are `SessionObserver`s next to the offline queue
(`CompositeSessionObserver`: one failing observer never stops the others).

### T-111 round-2 minors (done in T-113)

`IncidentDetailViewModel.ensureLoaded()` reloads a view model that a sign-out wiped when its screen opens again;
`OfflineQueue.session()` reads the generation before the owner; `IncidentsRepository.kick` launches with `CoroutineStart.ATOMIC`, so
its `finally` always resets the flag; actions dropped when the file is loaded (empty key or id, duplicate key, over the cap) are
reported once like the unreadable ones; the per-incident order test now gates the first send (`aGatedFirstSendLetsNothingOvertakeIt`);
the unused `Job` import of the repository is gone.

## QR sign-in (T-403, Q-126)
`auth/Pairing.kt` checks the scanned `dozor://pair?code=…&server=…` (exact code shape, 1024 chars, 8 params; release takes only
https://app.dozor.run, debug only loopback/10.0.2.2; another server is refused with its host shown). `auth/QrScanner.kt` runs the
Google code scanner (`play-services-code-scanner`, no camera permission, the manifest removes one). The confirmation screen shows
the server before `POST /auth/pairing`; a scanned code lives 5 min locally (the payload has no `expires_at`). Tests:
`test/.../auth/PairingTest`.

## Token encryption: fail closed (Tink 1.18)

- `AndroidKeysetManager` stores the keyset in the clear only when no master key URI is set or the device is below API 23. The app sets the URI and its minSdk is 26, so this should not happen. This is from memory of the Tink source, not checked here: verify on the Mac.
- Independent of that, `TinkSecretBox` refuses to run unless `AndroidKeyStore` really contains the master key after the keyset was built.
- If the keyset cannot be built (key lost or invalidated, corrupt prefs), it deletes the keyset prefs and the Keystore alias and builds once more. The old blob is then unreadable and is dropped, so the user signs in again and sign-in works. If the second build fails too, nothing is stored (sign-in shows an error); tokens are never written unencrypted. Covered by `ResilientSecretBoxTest` and `EncryptedTokenStoreTest`.
- If the keyset cannot be built twice in a row, the box resets once more before it rethrows, so no half-built key material stays.
- A one-off keyset failure signs the user out: the first failure wipes the keyset and the Keystore alias, the old token blob can no
  longer be decrypted, and the app treats it as "signed out". The user signs in again once; nothing is ever written unencrypted. This is
  the intended behaviour (to be recorded in the decisions log by the orchestrator: this task does not own `docs/`).
- Keystore, Tink and DataStore work runs on `Dispatchers.IO`.
- The `demoRelease` variant is disabled in `app/build.gradle.kts`; the fake backend can only be built as debug.

## Sign-out region, wrapper, one ignored test

- Sign-out revokes on the region of the session that ended (captured with the refresh token before the local clear), independent of the current sign-in settings: `AuthSource.logout(refreshToken, region)`.
- `gradle/wrapper/gradle-wrapper.properties` carries `distributionSha256Sum` of `gradle-8.13-bin.zip` (fetched from
  `https://services.gradle.org/distributions/gradle-8.13-bin.zip.sha256`, the official checksum file). Change it together with the version.
- `OkHttpTransportTest` is `@Ignore`d: it was never run and may not work on the plain JVM unit-test classpath with OkHttp 5. Moving it
  to `androidTest` needs the AndroidX test libraries (a new dependency), so that waits for the owner. Try it on the Mac, remove the
  annotation if it passes.

## What was never compiled

Everything. The riskiest spots, in the order they are likely to break:

1. `gradle/libs.versions.toml` and `app/build.gradle.kts`: versions were chosen from Maven metadata, not from a
   resolved build. AGP 8.13.2 with Kotlin 2.2.21 and Gradle 8.13 is a supported combination; androidx versions are
   pinned to the ones that work with `compileSdk 35`.
2. `core/storage/EncryptedTokenStore.kt`: Tink API (`AndroidKeysetManager`, `RegistryConfiguration`) and DataStore.
3. `core/api/HttpTransport.kt`: OkHttp 5 API (`response.body` non-null, `source.buffer`).
4. `core/design/Type.kt`: variable font with `FontVariation` (needs API 26+, which is the minSdk).
5. `core/design/Components.kt`: Material 3 `OutlinedTextField` colors, `KeyboardOptions(autoCorrectEnabled)`.
6. Compose screens in `auth/`, `shell/` and `incidents/` (imports, experimental opt-ins such as `ModalBottomSheet`; whether a
   `BackHandler` inside the sheet's window is called, otherwise Back just closes the sheet).
7. R8 rules for release (`proguard-rules.pro`): a release build has not been tried. The new `@Serializable` types
   (`ApiIncident...`, `QueuedAction`, `QueueSnapshot`) are read by kotlinx.serialization: check them on a release build too.
8. `incidents/queue/OfflineQueue.kt`: nested `withLock` lambdas with labelled returns (`return@withLock`), non-local `return` from
   `lock.withLock` in `open`.
9. `widgets/` (RemoteViews, `AppWidgetManager`, the `layout/widget_*.xml` files, the vector tint through `setInt("setColorFilter")`),
   `profile/ProfileScreen.kt` (zone dialog, `Settings.ACTION_APP_NOTIFICATION_SETTINGS`), `oncall/OnCallScreen.kt` (`return@Column`
   inside the sheet's column), `services/ServicesScreen.kt`.
10. New icons `ph_check`, `ph_warning`, `ph_check_circle`, `ph_arrow_up`, `ph_clock`, `ph_chat_text`, `ph_list` are stroke outlines drawn on
   the Phosphor grid, not the exact Phosphor exports; swap them for the real files when convenient.

## What the owner must check first on the Mac

1. Open `apps/android` in Android Studio, let it create the wrapper, sync. Fix version-resolution errors first (see 1).
2. `./gradlew :app:testLiveDebugUnitTest` - the pure-Kotlin tests should run without an emulator.
3. Run `demoDebug` on an emulator: sign in as `anna@acme.test`, then as `boris@acme.test` with TOTP and backup code;
   Profile > Two-factor authentication (screenshots must be blocked there); sign out; rotate the phone; switch dark/light.
4. Run `liveDebug` against the local API stand (port in `dozor.debugApiBaseUrl`); check that a sign-in reaches it.
5. `./gradlew :app:assembleLiveRelease` to see that R8 keeps the serializers (check by signing in on a release build).
