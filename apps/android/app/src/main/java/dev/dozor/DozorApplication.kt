package dev.dozor

import android.app.Application
import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.dozor.alerts.AlertSystem
import dev.dozor.auth.SessionState
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.Region
import dev.dozor.core.log.DozorLog
import dev.dozor.widgets.DozorWidgets
import kotlinx.coroutines.cancel

class DozorApplication : Application() {
    private var selected by mutableStateOf<AppContainer?>(null)
    val container: AppContainer get() = checkNotNull(selected)
    private val settings by lazy { getSharedPreferences("dozor_destination", MODE_PRIVATE) }

    /** Called only by the explicit confirmation on the sign-in screen. Old requests retain their original graph. */
    fun selectServer(current: AppContainer, next: ApiConfig): Boolean {
        if (current !== container || current.session.state.value !is SessionState.SignedOut ||
            current.localBackendUrl != null || current.isDemo || next.isLocal) return false
        if (!current.serverScope.retire { settings.edit().putString("origin", next.origin).commit() }) return false
        current.alerts.scope.cancel()
        selected = AppContainer(this, next)
        DozorWidgets.updateAll(this)
        return true
    }

    override fun onCreate() {
        super.onCreate()
        // Debug logging only, and every line goes through the redactor first.
        if (BuildConfig.DEBUG) DozorLog.sink = { tag, message -> Log.d(tag, message) }
        val server = if (BuildConfig.LOCAL_BACKEND) ApiConfig.local(BuildConfig.API_BASE_URL) else {
            val saved = settings.getString("origin", null)
            saved?.let { runCatching { ApiConfig.https(it) }.getOrNull() } ?: ApiConfig.forRegion(Region.RU)
        }
        selected = AppContainer(this, server)
        // The D5 channels exist from the first start, so the system settings list them before the first alert.
        AlertSystem.ensureChannels(this)
    }
}
