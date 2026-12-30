package dev.dozor.alerts

import android.content.Context
import android.content.SharedPreferences
import dev.dozor.AppContainer
import dev.dozor.BuildConfig
import dev.dozor.DozorApplication
import dev.dozor.auth.SessionObserver
import dev.dozor.auth.SessionState
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.OkHttpTransport
import dev.dozor.core.log.DozorLog
import dev.dozor.incidents.ActionOutcome
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.util.Locale
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** One press: its outcome, and whether that outcome is already in the notification (see [AlertsGraph.stillSending]). */
class Press internal constructor(val result: Deferred<AlertResult>, internal val settled: AtomicBoolean)

/**
 * Everything the alerts need, one per process (AppContainer.alerts). Entry points:
 *  - [onPage] / [onNewPushToken]: from the FCM service (`DozorMessagingService` through [FcmBridge], see [PushEntry]);
 *  - [act]: a button of the notification ([AlertActionReceiver]) or of D1 ([CriticalAlertActivity]);
 *  - [sessionObserver]: in the container's CompositeSessionObserver. A sign-out, or a session of another account, clears the
 *    shade, closes D1 and drops a pending incident link; a session start registers the device for that account (asking FCM for
 *    its token once) and lets [IncidentLinks] open links of that account's pages.
 * A page is drawn, opened and acted on only for the account it was sent to ([RecipientGuard], T-317).
 * Work runs on [scope], which outlives a receiver and a screen.
 */
class AlertsGraph(
    private val app: Context,
    private val handler: AlertActionHandler,
    val notifier: AlertNotifier,
    private val spent: SpentTokens,
    private val registrar: DeviceRegistrar,
    private val store: AlertPrefs,
    private val userId: () -> String?,
    /** The API origin of the current session (or the region picked for sign-in), e.g. `https://app.dozor.run`. */
    private val origin: () -> String?,
    val clock: () -> Long = System::currentTimeMillis,
    val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
    /** `critical_allowed` of the registration: the D5 state of this phone. Injectable for the JVM tests. */
    private val criticalAllowed: () -> Boolean = { AlertReadiness.criticalAllowed(AlertSystem.state(app)) },
    /**
     * Whose pages are shown here ([PageIntake]): the session's account, null when signed out. While the stored session is still being
     * read (a push started the process), the account of the last session start ([AlertPrefs.sessionUser]).
     */
    private val pageUser: () -> String? = userId,
    // FCM is tied to this APK's project. The wire payload carries no trusted installation identity.
    private val acceptPush: Boolean = true,
    /** The FCM token, asked once per session start ([PushTokenSource]). */
    private val tokenSource: PushTokenSource = PushTokenSource.NONE,
    /** Fixed lines only (outcome codes): never an id, a token or a text. */
    private val log: (String) -> Unit = {},
    /** Removes every notification of the app (a sign-out, an account switch). Injectable: the JVM tests have no NotificationManager. */
    private val cancelNotifications: () -> Unit = { notifier.cancelAll() },
) : PushSink {
    private val _closed = MutableSharedFlow<String>(extraBufferCapacity = 16)

    /** Incident ids whose alert is over here (acted on, recovered); [ALL] after a sign-out or an account switch. D1 closes on its id. */
    val closedIncidents: SharedFlow<String> = _closed.asSharedFlow()

    /** Serializes the outcome of a press with the "still sending" state, so a late "still sending" never hides an outcome. */
    private val postLock = Any()

    /** The user a session start was last handled for in this process: a second start for the same user changes nothing. */
    @Volatile
    private var startedUser: String? = null

    /** A data message of the notifier. Stamped with the receive time here, never trusting a time from the wire. */
    fun onPush(data: Map<String, String>) {
        onPage(PushParser.parseIncoming(data, clock()) ?: return)
    }

    /**
     * A page already parsed and stamped with its receive time ([PushParser.parseIncoming]; the FCM service via [FcmBridge]).
     * Only a page addressed to the signed-in account is drawn; any other one becomes the sign-in notice ([PageIntake]).
     */
    override fun onPage(push: AlertPush) {
        if (!acceptPush) return
        when (PageIntake.of(push, pageUser(), spent)) {
            PageIntake.SIGN_IN_NOTICE -> {
                log("push not_for_this_account")
                notifier.showSignInNotice()
            }
            PageIntake.ALREADY_ANSWERED -> Unit // FCM may deliver twice; a page whose token was already pressed is old news
            PageIntake.SHOW -> {
                if (push is IncidentPush && push.event == PushKeys.EVENT_RECOVERY) _closed.tryEmit(push.incidentId)
                notifier.show(push)
            }
        }
    }

    /** May D1 show (and act on) [push] now? The same rule as for drawing it: only for the account it was sent to. */
    fun isForThisAccount(push: AlertPush): Boolean = acceptPush && RecipientGuard.mine(push.recipient, pageUser())

    /** A new FCM registration token: stored, then the device registration runs for the signed-in account. */
    override fun onNewPushToken(token: String) {
        if (!acceptPush) return
        store.pushToken = token.trim().takeIf { it.isNotEmpty() }
        scope.launch { syncRegistration() }
    }

    /** One FCM path for tokens: the service's ([PushEntry]) and the one asked at a session start check them the same way. */
    private val bridge = FcmBridge(sink = this, clock = clock, log = log)

    private val registration = RegistrationSync(registrar, store, origin, criticalAllowed, clock)

    /** One press. The notification shows "sending" at once and the outcome when it is known. */
    fun act(target: ActionTarget, action: AlertAction): Press {
        val settled = AtomicBoolean(false)
        notifier.showSending(target)
        val job = scope.async {
            val result = try {
                handler.handle(target, action)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                AlertResult.OpenApp
            }
            synchronized(postLock) {
                settled.set(true)
                notifier.showResult(target, action, result)
            }
            if (result is AlertResult.Done || result == AlertResult.Queued || result == AlertResult.AlreadyResolved) {
                _closed.tryEmit(target.incidentId)
            }
            result
        }
        return Press(job, settled)
    }

    /** The receiver's time is up and [press] has no outcome yet: the shade says so and offers to open the app. */
    fun stillSending(target: ActionTarget, press: Press) {
        synchronized(postLock) {
            if (!press.settled.get()) notifier.showStillSending(target)
        }
    }

    /**
     * `POST /me/devices` for [user] when something changed since the server last accepted it; one at a time, in order
     * ([RegistrationSync]). [user] comes from the caller when it knows it: a session start fires before the session state says SignedIn.
     */
    suspend fun syncRegistration(user: String? = userId()) {
        if (acceptPush) registration.sync(user)
    }

    /** Whom the device is registered to: the session fallback acts only for this owner ([FallbackGuard]). */
    fun deviceOwner(): DeviceOwner? = store.lastSent?.owner

    private fun clearShade() {
        cancelNotifications()
        IncidentLinks.clear()
        _closed.tryEmit(ALL)
    }

    /**
     * The session turned out signed out. SessionManager announces no end when a restore finds no stored session (the Keystore lost
     * its key, the store was wiped), so the account of the last session start ([AlertPrefs.sessionUser]) would stay, and a later
     * cold start by a push would draw that account's pages with buttons while the session is read. It is ended here like a
     * sign-out instead (record cleared, shade cleared, D1 closed, links dropped). Nothing to do when no account is recorded.
     */
    suspend fun onSignedOut() {
        if (store.sessionUser != null) sessionObserver.ended()
    }

    val sessionObserver: SessionObserver = object : SessionObserver {
        override suspend fun started(region: String?, userId: String) {
            if (startedUser == userId) {
                IncidentLinks.sessionUser(userId)
                return
            }
            startedUser = userId
            // A session of another account than the last one (a sign-out that never reached us, a restored store): nothing of the
            // previous account stays on the screen.
            val previous = store.sessionUser
            if (previous != null && previous != userId) clearShade()
            store.sessionUser = userId
            // A link tapped before the session was known opens now, and only if its page was sent to this account.
            IncidentLinks.sessionUser(userId)
            scope.launch { syncRegistration(userId) }
            // Once per session start: a token whose onNewToken was missed still gets registered (checked like the service's).
            tokenSource.fetch { token -> bridge.onNewToken(token) }
        }

        override suspend fun ended() {
            startedUser = null
            store.sessionUser = null
            IncidentLinks.sessionUser(null)
            // Spent hashes stay: a token used before the sign-out is still used. The registration record stays too: it says whom
            // the server sends this device's pushes to until another account registers it.
            clearShade()
        }
    }

    companion object {
        const val ALL = "*"

        /**
         * Built from the container's public parts (AppContainer.alerts). The token client and the session client mirror the
         * container's own ApiClient (same origin rules, headers and language); the token client never touches the session, its 401
         * is final, and its call is bounded at [TOKEN_CALL_TIMEOUT_SECONDS]. Reads the session only inside lambdas: the session's
         * observer list holds [sessionObserver]. The demo flavor gets senders that do nothing: no network.
         */
        fun from(app: Context, c: AppContainer): AlertsGraph {
            val config = { c.server }
            val prefs = AlertPrefs(app.getSharedPreferences(AlertPrefs.FILE + c.suffix, Context.MODE_PRIVATE))
            val spent = HashedSpentTokens(load = { prefs.spentHashes }, save = { prefs.spentHashes = it })

            val tokens: TokenActionSender
            val registrar: DeviceRegistrar
            if (c.isDemo) {
                tokens = object : TokenActionSender {
                    override suspend fun send(request: ActionRequest, token: String, idempotencyKey: String) = Unit
                }
                registrar = object : DeviceRegistrar {
                    override suspend fun register(body: RegisterDeviceBody) = Unit
                }
            } else {
                val language = { c.viewer.me.value?.locale ?: if (Locale.getDefault().language == "ru") "ru" else "en" }
                val clientHeader = "android/${BuildConfig.VERSION_NAME}"
                val base = OkHttpTransport.defaultClient(allowCleartext = c.localBackendUrl != null)
                val tokenTransport = OkHttpTransport(base.newBuilder().callTimeout(TOKEN_CALL_TIMEOUT_SECONDS, TimeUnit.SECONDS).build())
                tokens = HttpTokenActionSender { token ->
                    ApiClient(
                        config = config,
                        transport = tokenTransport,
                        clientHeader = clientHeader,
                        language = language,
                        accessToken = { token },
                        onUnauthorized = { false },
                    )
                }
                registrar = HttpDeviceRegistrar(
                    ApiClient(
                        config = config,
                        transport = OkHttpTransport(base),
                        clientHeader = clientHeader,
                        language = language,
                        accessToken = { c.session.accessToken() },
                        onUnauthorized = { rejected -> c.session.onUnauthorized(rejected) },
                        regionConfig = { c.server },
                    ),
                )
            }

            val origin = {
                try {
                    config().origin
                } catch (e: IllegalArgumentException) {
                    null
                }
            }
            val log: (String) -> Unit = { DozorLog.d(TAG, it) }
            val graph = AlertsGraph(
                app = app,
                handler = AlertActionHandler(tokens, ContainerSessionActions(c, origin), spent, deviceOwner = { prefs.lastSent?.owner }),
                notifier = AlertNotifier(app),
                spent = spent,
                registrar = registrar,
                store = prefs,
                userId = { (c.session.state.value as? SessionState.SignedIn)?.user?.id },
                origin = origin,
                pageUser = {
                    when (val s = c.session.state.value) {
                        is SessionState.SignedIn -> s.user.id
                        SessionState.SignedOut -> null
                        // A push started the process and the stored session is not read yet: the account of the last session
                        // start. A press still needs the session itself (AlertActionHandler reads it).
                        SessionState.Loading -> prefs.sessionUser
                    }
                },
                acceptPush = !c.server.isCustom,
                tokenSource = if (c.isDemo || c.server.isCustom) PushTokenSource.NONE else FirebasePushTokenSource(log),
                log = log,
            )
            // Every time the session is known to be signed out (a restore that found nothing included): see onSignedOut. Runs on the
            // graph's scope, so the session is read only after this graph exists (the session's observer list holds it).
            graph.scope.launch {
                c.session.state.collect { if (it is SessionState.SignedOut) graph.onSignedOut() }
            }
            return graph
        }

        private const val TAG = "DozorPush"

        /** About 4 s: the token step of a press must end inside the receiver's 9 s (see [AlertActionHandler.STEP_TIMEOUT_MILLIS]). */
        const val TOKEN_CALL_TIMEOUT_SECONDS = 4L
    }
}

/**
 * The process's [AlertsGraph] (the container's). Receivers and the D1 activity can start in a cold process, before any screen:
 * the Application has built the container by then.
 */
object AlertsRuntime {
    fun graph(context: Context): AlertsGraph = (context.applicationContext as DozorApplication).container.alerts
}

/** What the push service calls (`DozorMessagingService`, T-373): the process's graph behind an [FcmBridge]. */
object PushEntry {
    private const val TAG = "DozorPush"

    fun bridge(context: Context): FcmBridge {
        val graph = AlertsRuntime.graph(context)
        return FcmBridge(sink = graph, clock = graph.clock, log = { DozorLog.d(TAG, it) })
    }
}

/** The signed-in session's path: the incidents repository (with its offline queue), as the incident screens use it. */
private class ContainerSessionActions(private val c: AppContainer, private val origin: () -> String?) : SessionActions {
    override suspend fun owner(): SessionOwner? {
        if (c.session.state.value is SessionState.Loading) {
            // A button can run before the app's first screen read the stored session. If the UI is reading it right now, wait for
            // it; otherwise read it ourselves, once per process, so a second restore does not announce the session start twice.
            withTimeoutOrNull(RESTORE_WAIT_MILLIS) { c.session.state.first { it !is SessionState.Loading } }
            if (c.session.state.value is SessionState.Loading) restore.runOnce { c.session.restore() }
        }
        val user = (c.session.state.value as? SessionState.SignedIn)?.user ?: return null
        return SessionOwner(user.id, origin() ?: return null)
    }

    // T-415: both act in the company of the page ([org], X-Dozor-Org), not in the one chosen in the app; null: the chosen one.
    override suspend fun lookup(incidentId: String, org: String?): IncidentSnapshot {
        val incident = c.incidents.get(incidentId, org).incident
        return IncidentSnapshot(incident.escalationLevel, incident.isOpen)
    }

    override suspend fun perform(action: AlertAction, incidentId: String, expectLevel: Int?, snoozeMinutes: Int, org: String?): ActionOutcome =
        c.incidents.perform(
            AlertRequests.kindOf(action),
            incidentId,
            minutes = if (action == AlertAction.SNOOZE) snoozeMinutes else null,
            expectLevel = if (action == AlertAction.ESCALATE) expectLevel else null,
            org = org,
        )

    companion object {
        private const val RESTORE_WAIT_MILLIS = 500L

        /**
         * Once per process: a restore from here never runs twice (SessionManager itself is outside T-112). A restore that throws (a
         * Keystore error) does not count, so the next press reads the session again instead of answering "sign in" until the
         * process dies.
         */
        private val restore = OnceUntilDone()
    }
}

/**
 * Runs a block at most once, counting only a run that finished: a run that threw (or was cancelled) lets the next caller try again.
 * Callers that come while a run is in progress skip it. Pure: unit-tested.
 */
class OnceUntilDone {
    private val started = AtomicBoolean(false)

    /** True when this call ran [block] to the end. */
    suspend fun runOnce(block: suspend () -> Unit): Boolean {
        if (!started.compareAndSet(false, true)) return false
        var done = false
        try {
            block()
            done = true
        } finally {
            if (!done) started.set(false)
        }
        return true
    }
}

/**
 * App-private, not backed up (the app has allowBackup=false). Holds the FCM token (it addresses this phone; not a credential), what
 * the server last accepted (with its owner), the account of the last session, and hashes of spent action tokens. Never an action
 * token itself.
 */
class AlertPrefs(private val prefs: SharedPreferences) : RegistrationStore {
    override var pushToken: String?
        get() = prefs.getString(KEY_PUSH_TOKEN, null)
        set(value) = putOrRemove(KEY_PUSH_TOKEN, value)

    override var sessionUser: String?
        get() = prefs.getString(KEY_SESSION_USER, null)
        set(value) = putOrRemove(KEY_SESSION_USER, value)

    override var lastSent: RegistrationPolicy.Sent?
        get() {
            val user = prefs.getString(KEY_SENT_USER, null) ?: return null
            val origin = prefs.getString(KEY_SENT_ORIGIN, null) ?: return null
            val hash = prefs.getString(KEY_SENT_HASH, null) ?: return null
            val since = prefs.getLong(KEY_SENT_SINCE, 0L).takeIf { it > 0 } ?: return null
            return RegistrationPolicy.Sent(user, origin, hash, prefs.getBoolean(KEY_SENT_CRITICAL, false), since)
        }
        set(value) {
            val e = prefs.edit()
            if (value == null) {
                e.remove(KEY_SENT_USER).remove(KEY_SENT_ORIGIN).remove(KEY_SENT_HASH).remove(KEY_SENT_CRITICAL).remove(KEY_SENT_SINCE)
            } else {
                e.putString(KEY_SENT_USER, value.userId)
                    .putString(KEY_SENT_ORIGIN, value.origin)
                    .putString(KEY_SENT_HASH, value.tokenHash)
                    .putBoolean(KEY_SENT_CRITICAL, value.criticalAllowed)
                    .putLong(KEY_SENT_SINCE, value.ownerSinceMillis)
            }
            e.apply()
        }

    var spentHashes: List<String>
        get() = prefs.getString(KEY_SPENT, null)?.split(',')?.filter { it.isNotEmpty() }.orEmpty()
        set(value) = prefs.edit().putString(KEY_SPENT, value.joinToString(",")).apply()

    private fun putOrRemove(key: String, value: String?) {
        val e = prefs.edit()
        if (value == null) e.remove(key) else e.putString(key, value)
        e.apply()
    }

    companion object {
        const val FILE = "dozor_alerts"
        private const val KEY_PUSH_TOKEN = "push_token"
        private const val KEY_SESSION_USER = "session_user"
        private const val KEY_SENT_USER = "sent_user"
        private const val KEY_SENT_ORIGIN = "sent_origin"
        private const val KEY_SENT_HASH = "sent_token_hash"
        private const val KEY_SENT_CRITICAL = "sent_critical_allowed"
        private const val KEY_SENT_SINCE = "sent_owner_since"
        private const val KEY_SPENT = "spent_token_hashes"
    }
}
