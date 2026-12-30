package dev.dozor.widgets

import android.content.Context
import dev.dozor.auth.SessionObserver
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json

/** A tiny string store, so the rules below can be tested without an Android runtime. */
interface WidgetPrefs {
    fun get(key: String): String?
    fun put(key: String, value: String?)
    fun clear()
}

class SharedWidgetPrefs(context: Context, suffix: String = (context.applicationContext as dev.dozor.DozorApplication).container.suffix) : WidgetPrefs {
    private val prefs = context.applicationContext.getSharedPreferences("dozor_widgets" + suffix, Context.MODE_PRIVATE)

    override fun get(key: String): String? = prefs.getString(key, null)

    override fun put(key: String, value: String?) {
        // commit(): the callers run on an IO dispatcher, and a sign-out clear must be on disk before it returns.
        val e = prefs.edit()
        if (value == null) e.remove(key) else e.putString(key, value)
        e.commit()
    }

    override fun clear() {
        prefs.edit().clear().commit()
    }
}

/** What the providers read. Any part can be missing; a part that cannot be decoded counts as missing. */
data class WidgetSnapshot(
    val owner: String?,
    val services: ServicesWidgetData?,
    val incident: IncidentWidgetData?,
    val onCall: OnCallWidgetData?,
)

/**
 * Widget data for the signed-in user, in app-private preferences (no secrets: counts, an incident title, a time).
 * It belongs to the session: [started] adopts the user (another user's data is wiped), [ended] wipes everything, and a late
 * write for anybody but the current owner is refused, so nothing of a signed-out user can reappear on the home screen.
 * Writes happen on an IO dispatcher, one at a time, and an older snapshot never replaces a newer one.
 */
class WidgetStore(
    private val prefs: WidgetPrefs,
    private val onChanged: () -> Unit,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
) : WidgetSink, SessionObserver {

    private val mutex = Mutex()

    override suspend fun started(region: String?, userId: String) {
        withContext(Dispatchers.IO) {
            mutex.withLock {
                if (prefs.get(OWNER) != userId) {
                    prefs.clear()
                    prefs.put(OWNER, userId)
                }
            }
        }
        onChanged()
    }

    override suspend fun ended() {
        // NonCancellable: a cancelled caller must still finish the wipe.
        withContext(NonCancellable + Dispatchers.IO) {
            mutex.withLock { prefs.clear() }
        }
        onChanged()
    }

    override fun publishServices(userId: String, data: ServicesWidgetData?) =
        write(userId, KEY_SERVICES, data?.let { CODEC.encodeToString(ServicesWidgetData.serializer(), it) }, data?.updatedAtMillis) { raw ->
            decode(raw, ServicesWidgetData.serializer())?.updatedAtMillis
        }

    override fun publishIncident(userId: String, data: IncidentWidgetData?) =
        write(userId, KEY_INCIDENT, data?.let { CODEC.encodeToString(IncidentWidgetData.serializer(), it) }, data?.updatedAtMillis) { raw ->
            decode(raw, IncidentWidgetData.serializer())?.updatedAtMillis
        }

    override fun publishOnCall(userId: String, data: OnCallWidgetData?) =
        write(userId, KEY_ONCALL, data?.let { CODEC.encodeToString(OnCallWidgetData.serializer(), it) }, data?.updatedAtMillis) { raw ->
            decode(raw, OnCallWidgetData.serializer())?.updatedAtMillis
        }

    private fun write(userId: String, key: String, encoded: String?, at: Long?, storedAt: (String) -> Long?) {
        scope.launch {
            val changed = mutex.withLock {
                if (prefs.get(OWNER) != userId) return@withLock false // signed out or another account: refuse
                val old = prefs.get(key)
                val oldAt = if (old == null) null else storedAt(old)
                if (at != null && oldAt != null && oldAt > at) return@withLock false // an older answer arrived late
                prefs.put(key, encoded)
                true
            }
            if (changed) onChanged()
        }
    }

    companion object {
        const val OWNER = "owner"
        const val KEY_SERVICES = "services"
        const val KEY_INCIDENT = "incident"
        const val KEY_ONCALL = "oncall"

        private val CODEC = Json { ignoreUnknownKeys = true; encodeDefaults = true }

        private fun <T> decode(raw: String?, serializer: kotlinx.serialization.KSerializer<T>): T? {
            if (raw == null) return null
            return try {
                CODEC.decodeFromString(serializer, raw)
            } catch (e: Exception) {
                null // a damaged value is the same as no value
            }
        }

        /** Synchronous read for the widget providers (a few short strings). */
        fun read(prefs: WidgetPrefs): WidgetSnapshot = WidgetSnapshot(
            owner = prefs.get(OWNER),
            services = decode(prefs.get(KEY_SERVICES), ServicesWidgetData.serializer()),
            incident = decode(prefs.get(KEY_INCIDENT), IncidentWidgetData.serializer()),
            onCall = decode(prefs.get(KEY_ONCALL), OnCallWidgetData.serializer()),
        )
    }
}
