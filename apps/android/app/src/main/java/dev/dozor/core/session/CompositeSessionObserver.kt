package dev.dozor.core.session

import dev.dozor.auth.SessionObserver
import kotlinx.coroutines.CancellationException

/**
 * Several parties follow the session (the offline queue, the widget snapshots). Each one is called in order and one that
 * throws never stops the others: a clean-up on sign-out must always reach everybody.
 */
class CompositeSessionObserver(private val observers: List<SessionObserver>) : SessionObserver {

    override suspend fun started(region: String?, userId: String) {
        for (o in observers) {
            try {
                o.started(region, userId)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // keep going: the others still need to hear it
            }
        }
    }

    override suspend fun ended() {
        for (o in observers) {
            try {
                o.ended()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // keep going
            }
        }
    }
}
