package dev.dozor

import android.app.Application
import android.util.Log
import dev.dozor.alerts.AlertSystem
import dev.dozor.core.log.DozorLog

class DozorApplication : Application() {
    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        // Debug logging only, and every line goes through the redactor first.
        if (BuildConfig.DEBUG) DozorLog.sink = { tag, message -> Log.d(tag, message) }
        container = AppContainer(this)
        // The D5 channels exist from the first start, so the system settings list them before the first alert.
        AlertSystem.ensureChannels(this)
    }
}
