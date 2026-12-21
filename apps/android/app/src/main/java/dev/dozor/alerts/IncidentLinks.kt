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
 *
 * T-317: a link carries the account its page was sent to ([AlertIntents.EXTRA_RECIPIENT]) and reaches [pending] only while that
 * account is the session's ([sessionUser], set by [AlertsGraph.sessionObserver]). A link offered before the session is known (a cold
 * start from a tap) waits for it; a session of another account drops it; a link without a recipient never opens.
 */
object IncidentLinks {
    private val _pending = MutableStateFlow<IncidentLink?>(null)
    val pending: StateFlow<IncidentLink?> = _pending.asStateFlow()

    private class Offered(val link: IncidentLink, val recipient: String?)

    private val lock = Any()
    private var offered: Offered? = null
    private var user: String? = null

    private val UUID = Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

    /** Pure: only a plain incident id is accepted, the number only when it is a positive Int. */
    fun parse(incidentId: String?, number: Long): IncidentLink? {
        val id = incidentId?.takeIf { UUID.matches(it) }?.lowercase() ?: return null
        return IncidentLink(id, if (number in 1..Int.MAX_VALUE) number.toInt() else 0)
    }

    /**
     * Takes the link out of [intent] (and removes it there, so the same intent never opens it twice). True when there was one; it is
     * opened only for its recipient ([offer] with a link).
     */
    fun offer(intent: Intent?): Boolean {
        if (intent == null) return false
        val link = parse(intent.getStringExtra(AlertIntents.EXTRA_INCIDENT_ID), intent.getLongExtra(AlertIntents.EXTRA_INCIDENT_NUMBER, 0L))
        val recipient = intent.getStringExtra(AlertIntents.EXTRA_RECIPIENT)
        discard(intent)
        if (link == null) return false
        offer(link, recipient)
        return true
    }

    /** [link] from a page sent to [recipient]: pending once (and only while) [recipient] is the session's account. */
    fun offer(link: IncidentLink, recipient: String?) {
        synchronized(lock) {
            offered = Offered(link, recipient?.takeIf { UUID.matches(it) }?.lowercase())
            publish()
        }
    }

    /** The account of the session, null when there is none. A link of another account is dropped, not kept for later. */
    fun sessionUser(userId: String?) {
        synchronized(lock) {
            user = userId
            val o = offered
            if (o != null && userId != null && !RecipientGuard.mine(o.recipient, userId)) offered = null
            publish()
        }
    }

    /** Removes a link from [intent] without opening it (nobody is signed in). */
    fun discard(intent: Intent?) {
        intent?.removeExtra(AlertIntents.EXTRA_INCIDENT_ID)
        intent?.removeExtra(AlertIntents.EXTRA_INCIDENT_NUMBER)
        intent?.removeExtra(AlertIntents.EXTRA_RECIPIENT)
    }

    /** The shell opened [link]. A newer link offered in the meantime stays. */
    fun consume(link: IncidentLink) {
        synchronized(lock) {
            if (offered?.link == link) offered = null
            publish()
        }
    }

    fun clear() {
        synchronized(lock) {
            offered = null
            publish()
        }
    }

    private fun publish() {
        val o = offered
        _pending.value = if (o != null && RecipientGuard.mine(o.recipient, user)) o.link else null
    }
}
