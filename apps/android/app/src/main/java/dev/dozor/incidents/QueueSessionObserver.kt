package dev.dozor.incidents

import dev.dozor.auth.SessionObserver
import dev.dozor.incidents.queue.OfflineQueue
import dev.dozor.incidents.queue.QueueOwner

/**
 * Ties the offline queue to the session: it opens for the owner (region + user id) when a session starts and is
 * cleared and closed when it ends (sign-out, a dead refresh token).
 */
class QueueSessionObserver(
    private val queue: OfflineQueue,
    private val repository: IncidentsRepository,
) : SessionObserver {

    override suspend fun started(region: String?, userId: String) {
        queue.open(ownerOf(region, userId))
        repository.kick(immediately = true) // anything left from the last run goes out now
    }

    override suspend fun ended() {
        queue.close()
    }

    companion object {
        /** Sessions stored before the region field have none: they still get one fixed owner name. */
        const val NO_REGION = "-"

        fun ownerOf(region: String?, userId: String) = QueueOwner(region ?: NO_REGION, userId)
    }
}
