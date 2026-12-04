# Dozor for Android

Native app (Kotlin, Jetpack Compose, Material 3). T-110 is the foundation: design tokens, API client, auth
(email + password, email code, TOTP and backup-code second factor, sign-out), the app shell with bottom navigation.
T-111 adds the incidents tab: the list (D3), one incident with its bottom sheet of actions (D4), the escalation
countdown and the offline action queue. Services and On call are still placeholders.

Demo code never ships in release: the `live` flavor contains no `FakeAuthSource` (it exists only in `src/demo`).
`AppContainer` gets its source and token store from the flavor-specific `SourceFactory`.

> **Never compiled.** This code was written on a machine with no JDK, so nothing here has been built, run or unit-tested
> yet. Treat the first build as the first review. See "What was never compiled" below.

## Requirements

- Android Studio (current stable; it brings its own JDK 17+, use it as the Gradle JDK).
- Android SDK Platform 35 (Studio offers to install it on first sync).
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
`app/src/main/res/xml/` (used by release) allows no cleartext at all. `release` has no configurable URL: it talks to
`https://ru.dozor.dev` or `https://eu.dozor.dev`, chosen by the region picker on the sign-in screen.

## Unit tests

```sh
cd apps/android
./gradlew test                            # all variants
./gradlew :app:testLiveDebugUnitTest      # shared tests only (the fake is not compiled in live)
./gradlew :app:testDemoDebugUnitTest      # shared tests + the fake source and session manager tests (src/testDemo)
```

JUnit 4 only (no Android runtime needed). T-111 adds: `OfflineQueueTest` (owner binding, late writes, idempotency keys,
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
  incidents      D3/D4 screens and view models, IncidentsRepository (send or queue), HttpIncidentsSource, Countdown,
                 QueueSessionObserver; incidents/queue: OfflineQueue, QueuedAction, FileQueueStorage
  shell          DozorApp (root), MainShell (top bar, bottom navigation, incidents tab, placeholders, profile)
  AppContainer, DozorApplication, MainActivity
app/src/main/res        strings (values = Russian, values-en = English), Phosphor icons, Inter font
app/src/debug/res/xml   debug-only network security config
app/src/demo            demo flavor only: FakeAuthSource, FakeIncidentsSource, DemoHint, SourceFactory (fakes + in-memory tokens), demo strings
app/src/live            live flavor only: SourceFactory (HTTP source + Keystore tokens), empty DemoHint
app/src/test            shared unit tests
app/src/testDemo        unit tests that need the fakes (FakeAuthSourceTest, SessionManagerTest, IncidentsRepositoryTest)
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

- Sign-out revokes on the region of the session that ended (captured with the refresh token before the local clear), not on the
  sign-in picker's region: `AuthSource.logout(refreshToken, region)`.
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
9. New icons `ph_check`, `ph_warning`, `ph_check_circle`, `ph_arrow_up`, `ph_clock`, `ph_chat_text`, `ph_list` are stroke outlines drawn on
   the Phosphor grid, not the exact Phosphor exports; swap them for the real files when convenient.

## What the owner must check first on the Mac

1. Open `apps/android` in Android Studio, let it create the wrapper, sync. Fix version-resolution errors first (see 1).
2. `./gradlew :app:testLiveDebugUnitTest` - the pure-Kotlin tests should run without an emulator.
3. Run `demoDebug` on an emulator: sign in as `anna@acme.test`, then as `boris@acme.test` with TOTP and backup code;
   Profile > Two-factor authentication (screenshots must be blocked there); sign out; rotate the phone; switch dark/light.
4. Run `liveDebug` against the local API stand (port in `dozor.debugApiBaseUrl`); check that a sign-in reaches it.
5. `./gradlew :app:assembleLiveRelease` to see that R8 keeps the serializers (check by signing in on a release build).
