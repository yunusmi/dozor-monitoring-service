package dev.dozor.alerts

import android.content.Intent
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** An incident an alert asked the app to open. [number] is for the top bar before the incident has loaded (0 when unknown). */
data class IncidentLink(val incidentId: String, val number: Int)

/**
 * "Open this incident" from an alert (a tap on a notification, "Открыть инцидент" on D1). MainActivity offers the intent; the
 * signed-in shell takes the link once ([consume]). A sign-out drops a link nobody took, so it never opens for the next account.
 */
object IncidentLinks {
    private val _pending = MutableStateFlow<IncidentLink?>(null)
    val pending: StateFlow<IncidentLink?> = _pending.asStateFlow()

    private val UUID = Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

    /** Pure: only a plain incident id is accepted, the number only when it is a positive Int. */
    fun parse(incidentId: String?, number: Long): IncidentLink? {
        val id = incidentId?.takeIf { UUID.matches(it) }?.lowercase() ?: return null
        return IncidentLink(id, if (number in 1..Int.MAX_VALUE) number.toInt() else 0)
    }

    /** Takes the link out of [intent] (and removes it there, so the same intent never opens it twice). True when there was one. */
    fun offer(intent: Intent?): Boolean {
        if (intent == null) return false
        val link = parse(intent.getStringExtra(AlertIntents.EXTRA_INCIDENT_ID), intent.getLongExtra(AlertIntents.EXTRA_INCIDENT_NUMBER, 0L))
        intent.removeExtra(AlertIntents.EXTRA_INCIDENT_ID)
        intent.removeExtra(AlertIntents.EXTRA_INCIDENT_NUMBER)
        if (link == null) return false
        _pending.value = link
        return true
    }

    /** Removes a link from [intent] without opening it (nobody is signed in). */
    fun discard(intent: Intent?) {
        intent?.removeExtra(AlertIntents.EXTRA_INCIDENT_ID)
        intent?.removeExtra(AlertIntents.EXTRA_INCIDENT_NUMBER)
    }

    /** The shell opened [link]. A newer link offered in the meantime stays. */
    fun consume(link: IncidentLink) {
        _pending.compareAndSet(link, null)
    }

    fun clear() {
        _pending.value = null
    }
}
