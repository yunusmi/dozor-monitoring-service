package dev.dozor

import android.content.Context
import dev.dozor.auth.AuthSource
import dev.dozor.auth.FakeAuthSource
import dev.dozor.auth.HttpAuthSource
import dev.dozor.auth.SessionManager
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.OkHttpTransport
import dev.dozor.core.api.Region
import dev.dozor.core.storage.EncryptedTokenStore
import dev.dozor.core.storage.InMemoryTokenStore
import dev.dozor.core.storage.TokenStore
import java.util.Locale

/**
 * Hand-wired dependencies, one per process (no DI framework yet). The wiring decides what the build talks to:
 *  - `demo` flavor: [FakeAuthSource] and in-memory tokens, no network, no Keystore;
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

    val isDemo: Boolean = BuildConfig.DEMO

    val tokenStore: TokenStore by lazy { if (isDemo) InMemoryTokenStore() else EncryptedTokenStore.create(app) }

    private val api: ApiClient by lazy {
        ApiClient(
            config = { ApiConfig.of(region, localBackendUrl) },
            transport = OkHttpTransport(OkHttpTransport.defaultClient(allowCleartext = localBackendUrl != null)),
            clientHeader = "android/${BuildConfig.VERSION_NAME}",
            language = { if (Locale.getDefault().language == "ru") "ru" else "en" },
            accessToken = { session.accessToken() },
            onUnauthorized = { rejected -> session.onUnauthorized(rejected) },
        )
    }

    val authSource: AuthSource by lazy { if (isDemo) FakeAuthSource(latencyMillis = 400) else HttpAuthSource(api) }

    val session: SessionManager by lazy { SessionManager(authSource, tokenStore) }
}
