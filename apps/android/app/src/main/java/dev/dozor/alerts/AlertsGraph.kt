package dev.dozor.alerts

import android.content.Context
import android.content.SharedPreferences
import dev.dozor.AppContainer
import dev.dozor.BuildConfig
import dev.dozor.DozorApplication
import dev.dozor.auth.SessionObserver
import dev.dozor.auth.SessionState
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.HttpTransport
import dev.dozor.core.api.OkHttpTransport
import dev.dozor.core.api.Region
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
import kotlinx.coroutines.launch
import java.util.Locale

/**
 * Everything the alerts need, one per process. Entry points:
 *  - [onPush] / [onNewPushToken]: from the FCM service (the firebase-messaging dependency is not in the project yet, see the report);
 *  - [act]: a button of the notification ([AlertActionReceiver]) or of D1 ([CriticalAlertActivity]);
 *  - [sessionObserver]: add to the container's CompositeSessionObserver so a sign-out clears the shade and a sign-in registers the device.
 * Work runs on [scope], which outlives a receiver and a screen: a press is not lost when the receiver's time is up.
 */
class AlertsGraph(
    private val app: Context,
    private val handler: AlertActionHandler,
    val notifier: AlertNotifier,
    private val spent: SpentTokens,
    private val registrar: DeviceRegistrar,
    private val store: AlertPrefs,
    private val userId: () -> String?,
    val clock: () -> Long = System::currentTimeMillis,
    val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
) {
    private val _closed = MutableSharedFlow<String>(extraBufferCapacity = 16)

    /** Incident ids whose alert is over here (acted on, recovered); [ALL] after a sign-out. D1 closes when it sees its id. */
    val closedIncidents: SharedFlow<String> = _closed.asSharedFlow()

    /** A data message of the notifier. */
    fun onPush(data: Map<String, String>) {
        val push = PushParser.parse(data) ?: return
        if (push is IncidentPush) {
            // FCM may deliver twice; a page whose token was already pressed is old news.
            if (push.actionToken != null && spent.contains(push.actionToken)) return
            if (push.event == PushKeys.EVENT_RECOVERY) _closed.tryEmit(push.incidentId)
        }
        notifier.show(push)
    }

    /** A new FCM registration token. */
    fun onNewPushToken(token: String) {
        store.pushToken = token.trim().takeIf { it.isNotEmpty() }
        scope.launch { syncRegistration() }
    }

    /** One press. The notification shows "sending" at once and the outcome when it is known. */
    fun act(target: ActionTarget, action: AlertAction): Deferred<AlertResult> {
        notifier.showSending(target)
        return scope.async {
            val result = try {
                handler.handle(target, action)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                AlertResult.OpenApp
            }
            notifier.showResult(target, action, result)
            if (result is AlertResult.Done || result == AlertResult.Queued || result == AlertResult.AlreadyResolved) {
                _closed.tryEmit(target.incidentId)
            }
            result
        }
    }

    /**
     * `POST /me/devices` when the token, the account or `critical_allowed` changed since the server last accepted it. A failure is
     * retried at the next chance (a session start, a new token, the D5 card coming back to the screen).
     */
    suspend fun syncRegistration() {
        val user = userId()
        val token = store.pushToken
        val critical = AlertReadiness.criticalAllowed(AlertSystem.state(app))
        if (!RegistrationPolicy.needed(user, token, critical, store.lastSent)) return
        val body = RegisterDeviceBody.of(token ?: return, critical) ?: return
        try {
            registrar.register(body)
            store.lastSent = RegistrationPolicy.Sent(user ?: return, HashedSpentTokens.hash(body.pushToken), critical)
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            // next chance
        }
    }

    val sessionObserver: SessionObserver = object : SessionObserver {
        override suspend fun started(region: String?, userId: String) {
            scope.launch { syncRegistration() }
        }

        override suspend fun ended() {
            notifier.cancelAll()
            spent.clear()
            store.lastSent = null
            _closed.tryEmit(ALL)
        }
    }

    companion object {
        const val ALL = "*"

        /**
         * Built from the container's public parts, so nothing outside this package has to change for the alerts to work. The token
         * client and the session client mirror the container's own ApiClient (same origin rules, headers and language); the token
         * client never touches the session, and its 401 is final.
         */
        fun from(app: Context, c: AppContainer): AlertsGraph {
            val transport: HttpTransport = OkHttpTransport(OkHttpTransport.defaultClient(allowCleartext = c.localBackendUrl != null))
            val config = { ApiConfig.of(Region.fromWire(c.session.activeRegion) ?: c.region, c.localBackendUrl) }
            val language = { c.viewer.me.value?.locale ?: if (Locale.getDefault().language == "ru") "ru" else "en" }
            val clientHeader = "android/${BuildConfig.VERSION_NAME}"
            val tokenClient = { token: String ->
                ApiClient(
                    config = config,
                    transport = transport,
                    clientHeader = clientHeader,
                    language = language,
                    accessToken = { token },
                    onUnauthorized = { false },
                )
            }
            val sessionClient = ApiClient(
                config = config,
                transport = transport,
                clientHeader = clientHeader,
                language = language,
                accessToken = { c.session.accessToken() },
                onUnauthorized = { rejected -> c.session.onUnauthorized(rejected) },
                regionConfig = { ApiConfig.of(it, c.localBackendUrl) },
            )
            val prefs = AlertPrefs(app.getSharedPreferences(AlertPrefs.FILE, Context.MODE_PRIVATE))
            val spent = HashedSpentTokens(load = { prefs.spentHashes }, save = { prefs.spentHashes = it })
            return AlertsGraph(
                app = app,
                handler = AlertActionHandler(HttpTokenActionSender(tokenClient), ContainerSessionActions(c), spent),
                notifier = AlertNotifier(app),
                spent = spent,
                registrar = HttpDeviceRegistrar(sessionClient),
                store = prefs,
                userId = { (c.session.state.value as? SessionState.SignedIn)?.user?.id },
            )
        }
    }
}

/** The process's [AlertsGraph]. Receivers and the D1 activity can start in a cold process, before any screen. */
object AlertsRuntime {
    @Volatile
    private var graph: AlertsGraph? = null

    fun graph(context: Context): AlertsGraph =
        graph ?: synchronized(this) {
            graph ?: run {
                val app = context.applicationContext
                AlertsGraph.from(app, (app as DozorApplication).container).also { graph = it }
            }
        }
}

/**
 * What a push service calls. The FCM service itself (`FirebaseMessagingService`) needs the firebase-messaging dependency, which the
 * project does not have yet; it is two lines over these (see the T-112 report).
 */
object PushEntry {
    fun onMessage(context: Context, data: Map<String, String>) = AlertsRuntime.graph(context).onPush(data)

    fun onNewToken(context: Context, token: String) = AlertsRuntime.graph(context).onNewPushToken(token)
}

/** The signed-in session's path: the incidents repository (with its offline queue), as the incident screens use it. */
private class ContainerSessionActions(private val c: AppContainer) : SessionActions {
    override suspend fun signedIn(): Boolean {
        // A push button can run before the app's first screen read the stored session.
        if (c.session.state.value is SessionState.Loading) c.session.restore()
        return c.session.state.value is SessionState.SignedIn
    }

    override suspend fun lookup(incidentId: String): IncidentSnapshot {
        val incident = c.incidents.get(incidentId).incident
        return IncidentSnapshot(incident.escalationLevel, incident.isOpen)
    }

    override suspend fun perform(action: AlertAction, incidentId: String, expectLevel: Int?, snoozeMinutes: Int): ActionOutcome =
        c.incidents.perform(
            AlertRequests.kindOf(action),
            incidentId,
            minutes = if (action == AlertAction.SNOOZE) snoozeMinutes else null,
            expectLevel = if (action == AlertAction.ESCALATE) expectLevel else null,
        )
}

/**
 * App-private, not backed up (the app has allowBackup=false). Holds the FCM token (it addresses this phone; not a credential), what
 * the server last accepted, and hashes of spent action tokens. Never an action token itself.
 */
class AlertPrefs(private val prefs: SharedPreferences) {
    var pushToken: String?
        get() = prefs.getString(KEY_PUSH_TOKEN, null)
        set(value) {
            val e = prefs.edit()
            if (value == null) e.remove(KEY_PUSH_TOKEN) else e.putString(KEY_PUSH_TOKEN, value)
            e.apply()
        }

    var lastSent: RegistrationPolicy.Sent?
        get() {
            val user = prefs.getString(KEY_SENT_USER, null) ?: return null
            val hash = prefs.getString(KEY_SENT_HASH, null) ?: return null
            return RegistrationPolicy.Sent(user, hash, prefs.getBoolean(KEY_SENT_CRITICAL, false))
        }
        set(value) {
            val e = prefs.edit()
            if (value == null) {
                e.remove(KEY_SENT_USER).remove(KEY_SENT_HASH).remove(KEY_SENT_CRITICAL)
            } else {
                e.putString(KEY_SENT_USER, value.userId).putString(KEY_SENT_HASH, value.tokenHash).putBoolean(KEY_SENT_CRITICAL, value.criticalAllowed)
            }
            e.apply()
        }

    var spentHashes: List<String>
        get() = prefs.getString(KEY_SPENT, null)?.split(',')?.filter { it.isNotEmpty() }.orEmpty()
        set(value) = prefs.edit().putString(KEY_SPENT, value.joinToString(",")).apply()

    companion object {
        const val FILE = "dozor_alerts"
        private const val KEY_PUSH_TOKEN = "push_token"
        private const val KEY_SENT_USER = "sent_user"
        private const val KEY_SENT_HASH = "sent_token_hash"
        private const val KEY_SENT_CRITICAL = "sent_critical_allowed"
        private const val KEY_SPENT = "spent_token_hashes"
    }
}
