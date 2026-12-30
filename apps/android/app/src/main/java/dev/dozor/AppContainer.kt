package dev.dozor

import android.content.Context
import dev.dozor.alerts.AlertsGraph
import dev.dozor.auth.AuthSource
import dev.dozor.auth.SessionManager
import dev.dozor.auth.SessionState
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.OkHttpTransport
import dev.dozor.core.api.Region
import dev.dozor.core.company.CompanySource
import dev.dozor.core.company.CompanyStore
import dev.dozor.core.company.MemberDirectory
import dev.dozor.core.company.PrefsCompanyChoiceStore
import dev.dozor.core.offline.FileOfflineStorage
import dev.dozor.core.offline.OfflineCache
import dev.dozor.core.session.CompositeSessionObserver
import dev.dozor.core.storage.TokenStore
import dev.dozor.oncall.OnCallSource
import dev.dozor.profile.ProfileSource
import dev.dozor.profile.ViewerProfile
import dev.dozor.services.ServicesSource
import dev.dozor.shell.ShellDeps
import dev.dozor.widgets.DozorWidgets
import dev.dozor.widgets.SharedWidgetPrefs
import dev.dozor.widgets.WidgetStore
import dev.dozor.incidents.IncidentsRepository
import dev.dozor.incidents.IncidentsSource
import dev.dozor.incidents.QueueSessionObserver
import dev.dozor.incidents.queue.FileQueueStorage
import dev.dozor.incidents.queue.OfflineQueue
import java.io.File
import java.util.Locale

/**
 * Hand-wired dependencies, one per selected origin (no DI framework yet). The wiring decides what the build talks to:
 *  - `demo` flavor: the fake source and in-memory tokens (src/demo/.../SourceFactory.kt; the live flavor contains no demo code), no network, no Keystore;
 *  - `live` + debug: the LOCAL backend only (BuildConfig.API_BASE_URL, 10.0.2.2), cleartext allowed by the debug config;
 *  - `live` + release: the built-in or explicitly confirmed HTTPS origin.
 */
class AppContainer(context: Context, val server: ApiConfig) {
    val serverScope = ServerScope()
    val suffix = "_" + server.storageId
    private val app = context.applicationContext
    private val prefs = app.getSharedPreferences("dozor_settings" + suffix, Context.MODE_PRIVATE)

    /** Non-secret setting: which regional contour the account lives in. */
    var region: Region
        get() = Region.fromWire(prefs.getString("region", null)) ?: Region.RU
        set(value) {
            prefs.edit().putString("region", value.wire).apply()
        }

    /** Debug builds point at the local backend; release builds have none. */
    val localBackendUrl: String? = if (BuildConfig.LOCAL_BACKEND) BuildConfig.API_BASE_URL else null

    val isDemo: Boolean = SourceFactory.IS_DEMO

    val tokenStore: TokenStore by lazy { SourceFactory.tokenStore(app, suffix) }

    private val api: ApiClient by lazy {
        ApiClient(
            config = { server },
            transport = OkHttpTransport(OkHttpTransport.defaultClient(allowCleartext = localBackendUrl != null)),
            clientHeader = "android/${BuildConfig.VERSION_NAME}",
            // The account's language (Q-62) once it is known, else the device's.
            language = { viewer.me.value?.locale ?: if (Locale.getDefault().language == "ru") "ru" else "en" },
            accessToken = { session.accessToken() },
            onUnauthorized = { rejected -> session.onUnauthorized(rejected) },
            regionConfig = { server },
            // X-Dozor-Org on company routes (T-394, Q-46); account routes and /orgs/{org} paths never carry it.
            company = { companies.currentId() },
        )
    }

    private val companySource: CompanySource by lazy { SourceFactory.companySource(api) }

    /**
     * The company of the session (T-394): `GET /me/orgs`, the choice remembered per account in the settings file, the scope
     * generation of company data. Leaving a company wipes the widget data of the session, so no widget shows the company left behind.
     */
    val companies: CompanyStore by lazy {
        CompanyStore(
            companySource,
            PrefsCompanyChoiceStore(prefs),
            onLeft = {
                val user = (session.state.value as? SessionState.SignedIn)?.user?.id
                if (user != null) {
                    widgetStore.publishServices(user, null)
                    widgetStore.publishIncident(user, null)
                    widgetStore.publishOnCall(user, null)
                }
            },
            // T-397: the lists of the session's company, kept across a restart in the app-private files directory.
            offline = OfflineCache(FileOfflineStorage(File(app.filesDir, "dozor_offline" + suffix))),
        )
    }

    /** Names of the people of the current company (on call, "ведёт ..." on incidents). */
    private val members: MemberDirectory by lazy { MemberDirectory(companySource, { companies.currentId() }) }

    val authSource: AuthSource by lazy { SourceFactory.authSource(api) }

    /** Wall clock for the screens (the escalation countdown); tests and previews pass their own. */
    val clock: () -> Long = System::currentTimeMillis

    private val incidentsSource: IncidentsSource by lazy { SourceFactory.incidentsSource(api) }

    /** Actions taken offline, in the app-private files directory; bound to the session owner by [QueueSessionObserver]. */
    private val actionQueue: OfflineQueue by lazy { OfflineQueue(
            FileQueueStorage(File(app.filesDir, "dozor_action_queue$suffix.json")),
            sessionActive = { session.state.value is SessionState.SignedIn },
        ) }

    val incidents: IncidentsRepository by lazy { IncidentsRepository(incidentsSource, actionQueue, company = { companies.currentId() }) }

    /** The person as the server last said it (time zone, language); emptied when the session ends. */
    val viewer: ViewerProfile by lazy { ViewerProfile() }

    /** Data for the home-screen widgets (D6), bound to the session owner and wiped at sign-out. */
    val widgetStore: WidgetStore by lazy { WidgetStore(SharedWidgetPrefs(app, suffix), onChanged = { DozorWidgets.updateAll(app) }) }

    private val servicesSource: ServicesSource by lazy { SourceFactory.servicesSource(api) }
    private val onCallSource: OnCallSource by lazy { SourceFactory.onCallSource(api, members) }
    private val profileSource: ProfileSource by lazy {
        SourceFactory.profileSource(api) { (session.state.value as? SessionState.SignedIn)?.user }
    }

    /** What the tabs besides Incidents need. */
    val shellDeps: ShellDeps by lazy {
        ShellDeps(servicesSource, onCallSource, profileSource, viewer, widgetStore, incidents.sessionGeneration, companies, members)
    }

    val session: SessionManager by lazy {
        SessionManager(
            authSource,
            tokenStore,
            observer = CompositeSessionObserver(
                // The company store first: by the time anything else hears of a new session, no company of the old one is current.
                listOf(companies, members, QueueSessionObserver(actionQueue, incidents), viewer, widgetStore, alerts.sessionObserver),
            ),
        )
    }

    /**
     * Critical alerts (T-112): pushes, their buttons and D1. A sign-out clears the shade; a sign-in registers the device.
     * Built from the public parts of this container only, and reads the session lazily (inside lambdas), so it can sit in the
     * session's observer list without a cycle.
     */
    val alerts: AlertsGraph by lazy { AlertsGraph.from(app, this) }
}
