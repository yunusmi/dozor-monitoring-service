package dev.dozor.incidents.queue

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json

/**
 * Actions taken without a connection, sent later. Rules (from the iOS T-101 review):
 *  - bound to the session owner ([QueueOwner]: region + user id). [open] discards a file of another owner, [close]
 *    (sign-out, an expired session) clears the file and the memory, and nothing that was in flight can write after it
 *    (every write is checked against the generation under the lock, so a late write never revives the queue);
 *  - FIFO per incident: the head of an incident is sent before anything behind it; a transient failure holds back only
 *    that incident;
 *  - every action keeps its Idempotency-Key ([QueuedAction.key]);
 *  - bounded: [maxActions]; an action older than [maxAgeMillis], or one the server keeps failing [maxAttempts] times, is
 *    dropped and reported;
 *  - a 2xx answer with an unreadable body counts as sent ([classify]);
 *  - an action the server refuses is dropped and reported ONCE ([rejections], consumed by the UI), with the note text.
 *
 * Network and IO happen outside the state lock (only the file write is inside it), and on whatever dispatcher the
 * caller uses: the storage itself switches to IO.
 */
class OfflineQueue(
    private val storage: QueueStorage,
    private val clock: () -> Long = System::currentTimeMillis,
    private val maxActions: Int = MAX_ACTIONS,
    private val maxAttempts: Int = MAX_ATTEMPTS,
    private val maxAgeMillis: Long = MAX_AGE_MILLIS,
) {
    private val lock = Mutex()
    private val flushLock = Mutex()
    @Volatile
    private var owner: QueueOwner? = null
    private var generation = 0L

    private val _actions = MutableStateFlow<List<QueuedAction>>(emptyList())
    val actions: StateFlow<List<QueuedAction>> = _actions.asStateFlow()

    private val _rejections = MutableStateFlow<List<QueueRejection>>(emptyList())

    /** Actions given up on and not yet shown. The UI shows them once and calls [consumeRejections]. */
    val rejections: StateFlow<List<QueueRejection>> = _rejections.asStateFlow()

    val isOpen: Boolean get() = owner != null

    fun hasPending(incidentId: String): Boolean = _actions.value.any { it.incidentId == incidentId }

    /**
     * Binds the queue to [newOwner] and loads its file. A file written for another owner (or unreadable) is deleted, not
     * loaded. Calling it again for the same owner changes nothing.
     */
    suspend fun open(newOwner: QueueOwner) {
        lock.withLock {
            if (owner == newOwner) return
            generation += 1
            owner = null
            _actions.value = emptyList()
            _rejections.value = emptyList()
            val loaded = load(newOwner)
            owner = newOwner
            _actions.value = loaded
        }
    }

    /** Sign-out or expiry: forget everything and delete the file. Cannot be cancelled half way. */
    suspend fun close() {
        withContext(NonCancellable) {
            lock.withLock {
                generation += 1
                owner = null
                _actions.value = emptyList()
                _rejections.value = emptyList()
                try {
                    storage.clear()
                } catch (e: Exception) {
                    // A file that cannot be deleted still belongs to the old owner and is discarded on the next open of another owner.
                }
            }
        }
    }

    /** Saves a new action behind everything already queued. [action.attempts] is reset. */
    suspend fun enqueue(action: QueuedAction): EnqueueResult = lock.withLock {
        val current = owner ?: return@withLock EnqueueResult.Closed
        if (_actions.value.any { it.key == action.key }) return@withLock EnqueueResult.Queued // same key: already saved
        if (_actions.value.size >= maxActions) return@withLock EnqueueResult.Full
        val next = _actions.value + action.copy(attempts = 0)
        try {
            persist(current, next)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return@withLock EnqueueResult.StorageFailed
        }
        _actions.value = next
        EnqueueResult.Queued
    }

    /** The user saw these: they are not shown again. */
    fun consumeRejections(keys: Set<String>) {
        _rejections.value = _rejections.value.filterNot { it.key in keys }
    }

    /**
     * Sends what can be sent, in order per incident. One flush at a time. Returns early with [FlushResult.AuthEnded]
     * when the server no longer accepts the session.
     */
    suspend fun flush(send: suspend (QueuedAction) -> Unit): FlushResult = flushLock.withLock {
        val gen = lock.withLock { if (owner == null) return@withLock null else generation } ?: return@withLock FlushResult.Closed
        val held = HashSet<String>() // incidents with a transient failure in this pass: nothing behind their head may go
        var sent = 0
        while (true) {
            val next = lock.withLock {
                if (generation != gen) null else _actions.value.firstOrNull { it.incidentId !in held }
            } ?: break
            if (clock() - next.createdAtMillis > maxAgeMillis) {
                if (!finish(gen, next, RejectReason.EXPIRED, null)) return@withLock FlushResult.Closed
                continue
            }
            val outcome = try {
                send(next)
                SendOutcome.Sent
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                classify(e)
            } catch (e: IllegalArgumentException) {
                SendOutcome.Invalid // a damaged stored action (bad id): it can never be sent
            }
            when (outcome) {
                SendOutcome.Sent -> {
                    if (!finish(gen, next, null, null)) return@withLock FlushResult.Closed
                    sent += 1
                }
                is SendOutcome.Rejected ->
                    if (!finish(gen, next, RejectReason.SERVER_REFUSED, outcome.code)) return@withLock FlushResult.Closed
                SendOutcome.Invalid ->
                    if (!finish(gen, next, RejectReason.INVALID, ApiErrorCode.VALIDATION_FAILED)) return@withLock FlushResult.Closed
                is SendOutcome.Transient -> {
                    held += next.incidentId
                    if (outcome.countsAsAttempt && !countAttempt(gen, next)) return@withLock FlushResult.Closed
                }
                SendOutcome.AuthEnded -> return@withLock FlushResult.AuthEnded
            }
        }
        if (lock.withLock { generation != gen }) FlushResult.Closed else FlushResult.Done(sent, _actions.value.size)
    }

    // ---- internals, all under [lock] and checked against the generation ----

    /** Removes [action]; with a [reason] it is also reported. False when the queue was closed meanwhile (nothing is written). */
    private suspend fun finish(gen: Long, action: QueuedAction, reason: RejectReason?, code: ApiErrorCode?): Boolean =
        lock.withLock {
            val current = owner
            if (generation != gen || current == null) return@withLock false
            val next = _actions.value.filterNot { it.key == action.key }
            persistQuietly(current, next)
            _actions.value = next
            if (reason != null) {
                _rejections.value = _rejections.value + QueueRejection(action.key, action.incidentId, action.kind, reason, code, action.text)
            }
            true
        }

    /** One more failed attempt; at the cap the action is dropped and reported. False when closed meanwhile. */
    private suspend fun countAttempt(gen: Long, action: QueuedAction): Boolean =
        lock.withLock {
            val current = owner
            if (generation != gen || current == null) return@withLock false
            val attempts = action.attempts + 1
            if (attempts >= maxAttempts) {
                val next = _actions.value.filterNot { it.key == action.key }
                persistQuietly(current, next)
                _actions.value = next
                _rejections.value = _rejections.value + QueueRejection(action.key, action.incidentId, action.kind, RejectReason.TOO_MANY_ATTEMPTS, null, action.text)
            } else {
                val next = _actions.value.map { if (it.key == action.key) it.copy(attempts = attempts) else it }
                persistQuietly(current, next)
                _actions.value = next
            }
            true
        }

    private suspend fun persist(current: QueueOwner, list: List<QueuedAction>) {
        storage.write(CODEC.encodeToString(QueueSnapshot.serializer(), QueueSnapshot(owner = current, actions = list)))
    }

    /** A failed write after a send must not undo the send: memory stays right, the file catches up on the next change. */
    private suspend fun persistQuietly(current: QueueOwner, list: List<QueuedAction>) {
        try {
            persist(current, list)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // keep going
        }
    }

    /** Reads the file; a file of another owner, a damaged one or a future version is deleted and gives an empty queue. */
    private suspend fun load(forOwner: QueueOwner): List<QueuedAction> {
        val raw: String? = try {
            storage.read()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return emptyList()
        }
        if (raw == null) return emptyList()
        val snapshot = try {
            CODEC.decodeFromString(QueueSnapshot.serializer(), raw)
        } catch (e: Exception) {
            null
        }
        if (snapshot == null || snapshot.owner != forOwner || snapshot.v != 1) {
            try {
                storage.clear()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // discarded in memory anyway
            }
            return emptyList()
        }
        return snapshot.actions
            .filter { it.key.isNotEmpty() && it.incidentId.isNotEmpty() }
            .distinctBy { it.key }
            .take(maxActions)
    }

    companion object {
        /** At most this many actions wait; a full queue refuses and the user is told. */
        const val MAX_ACTIONS = 50

        /** Failed sends with a server answer (5xx, 429) before an action is given up on. */
        const val MAX_ATTEMPTS = 8

        /** An action older than this is stale (an ack from yesterday means nothing) and is dropped. */
        const val MAX_AGE_MILLIS = 24L * 60 * 60 * 1000

        private val CODEC = Json { ignoreUnknownKeys = true; encodeDefaults = true }

        /**
         * What a failed send means:
         *  - a 2xx whose body could not be read: the server did it, so it counts as SENT;
         *  - 401-type: the session is gone (the client already refreshed once);
         *  - no answer (offline, timeout): try later, does not count against the attempt cap;
         *  - 429, 5xx, "in progress": try later, counts;
         *  - anything else 4xx: the server refuses; drop and report.
         */
        fun classify(e: ApiException): SendOutcome = when {
            e.code == ApiErrorCode.MALFORMED_RESPONSE && e.httpStatus in 200..299 -> SendOutcome.Sent
            e.isAuthFailure -> SendOutcome.AuthEnded
            e.code == ApiErrorCode.NETWORK || e.code == ApiErrorCode.TIMEOUT -> SendOutcome.Transient(countsAsAttempt = false)
            e.code == ApiErrorCode.RATE_LIMITED ||
                e.code == ApiErrorCode.UNAVAILABLE ||
                e.code == ApiErrorCode.INTERNAL ||
                e.code == ApiErrorCode.IDEMPOTENCY_IN_PROGRESS ||
                e.code == ApiErrorCode.RESPONSE_TOO_LARGE -> SendOutcome.Transient(countsAsAttempt = true)
            e.code == ApiErrorCode.UNKNOWN && e.httpStatus >= 500 -> SendOutcome.Transient(countsAsAttempt = true)
            else -> SendOutcome.Rejected(e.code)
        }
    }
}
