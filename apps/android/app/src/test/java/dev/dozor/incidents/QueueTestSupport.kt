package dev.dozor.incidents

import dev.dozor.incidents.queue.QueueStorage
import dev.dozor.incidents.queue.QueuedAction

/** The queue file in memory; the tests can read what a restart would find, and make writes fail. */
class InMemoryQueueStorage(var content: String? = null) : QueueStorage {
    var failWrites = false
    var clears = 0

    override suspend fun read(): String? = content

    override suspend fun write(text: String) {
        if (failWrites) throw java.io.IOException("disk full")
        content = text
    }

    override suspend fun clear() {
        clears += 1
        content = null
    }
}

fun action(
    key: String,
    incident: String = "inc-1",
    kind: IncidentAction = IncidentAction.ACK,
    at: Long = 1_000_000L,
    text: String? = null,
    minutes: Int? = null,
    attempts: Int = 0,
    expectLevel: Int? = null,
) = QueuedAction(key, incident, kind, minutes, text, at, attempts, expectLevel)

/** Enqueues in the queue's current session (the usual case); a closed queue gets a generation that matches nothing. */
suspend fun dev.dozor.incidents.queue.OfflineQueue.add(a: QueuedAction) = enqueue(a, session() ?: -1L)
