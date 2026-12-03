package dev.dozor

import android.content.Context
import dev.dozor.auth.AuthSource
import dev.dozor.auth.SessionManager
import dev.dozor.auth.SessionState
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.OkHttpTransport
import dev.dozor.core.api.Region
import dev.dozor.core.storage.TokenStore
import dev.dozor.incidents.IncidentsRepository
import dev.dozor.incidents.IncidentsSource
import dev.dozor.incidents.QueueSessionObserver
import dev.dozor.incidents.queue.FileQueueStorage
import dev.dozor.incidents.queue.OfflineQueue
import java.io.File
import java.util.Locale

/**
 * Hand-wired dependencies, one per process (no DI framework yet). The wiring decides what the build talks to:
 *  - `demo` flavor: the fake source and in-memory tokens (src/demo/.../SourceFactory.kt; the live flavor contains no demo code), no network, no Keystore;
 *  - `live` + debug: the LOCAL backend only (BuildConfig.API_BASE_URL, 10.0.2.2), cleartext allowed by the debug config;
 *  - `live` + release: https://<region host> only.
 */
class AppContainer(context: Context) {
    private val app = context.applicationContext
    private val prefs = app.getSharedPreferences("dozor_settings", Context.MODE_PRIVATE)

    /** Non-secret setting: which regional contour the account lives in. */
    var region: Region
        get() = Region.fromWire(prefs.getString("region", null)) ?: Region.RU
        set(value) {
            prefs.edit().putString("region", value.wire).apply()
        }

    /** Debug builds point at the local backend; release builds have none. */
    val localBackendUrl: String? = if (BuildConfig.LOCAL_BACKEND) BuildConfig.API_BASE_URL else null

    val isDemo: Boolean = SourceFactory.IS_DEMO

    val tokenStore: TokenStore by lazy { SourceFactory.tokenStore(app) }

    private val api: ApiClient by lazy {
        ApiClient(
            config = { ApiConfig.of(Region.fromWire(session.activeRegion) ?: region, localBackendUrl) },
            transport = OkHttpTransport(OkHttpTransport.defaultClient(allowCleartext = localBackendUrl != null)),
            clientHeader = "android/${BuildConfig.VERSION_NAME}",
            language = { if (Locale.getDefault().language == "ru") "ru" else "en" },
            accessToken = { session.accessToken() },
            onUnauthorized = { rejected -> session.onUnauthorized(rejected) },
            regionConfig = { ApiConfig.of(it, localBackendUrl) },
        )
    }

    val authSource: AuthSource by lazy { SourceFactory.authSource(api) }

    /** Wall clock for the screens (the escalation countdown); tests and previews pass their own. */
    val clock: () -> Long = System::currentTimeMillis

    private val incidentsSource: IncidentsSource by lazy { SourceFactory.incidentsSource(api) }

    /** Actions taken offline, in the app-private files directory; bound to the session owner by [QueueSessionObserver]. */
    private val actionQueue: OfflineQueue by lazy { OfflineQueue(
            FileQueueStorage(File(app.filesDir, "dozor_action_queue.json")),
            sessionActive = { session.state.value is SessionState.SignedIn },
        ) }

    val incidents: IncidentsRepository by lazy { IncidentsRepository(incidentsSource, actionQueue) }

    val session: SessionManager by lazy {
        SessionManager(authSource, tokenStore, observer = QueueSessionObserver(actionQueue, incidents))
    }
}
