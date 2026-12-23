package dev.dozor.incidents.queue

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.incidents.IncidentAction
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull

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
    /** True while the app still has a signed-in session. A 401-type answer ends the queue only when this is false. */
    private val sessionActive: () -> Boolean = { false },
) {
    private val lock = Mutex()
    private val flushLock = Mutex()
    @Volatile
    private var owner: QueueOwner? = null
    @Volatile
    private var generation = 0L

    /** Bumped whenever the owner changes (open, close): view models drop what they show when it moves. */
    private val _generationFlow = MutableStateFlow(0L)
    val generationFlow: StateFlow<Long> = _generationFlow.asStateFlow()

    private fun bump() {
        generation += 1
        _generationFlow.value = generation
    }

    /** The current owner's generation, or null when closed. Capture it before work that may enqueue later. */
    fun session(): Long? {
        // Generation first, owner second: if the owner changes in between, either the owner is gone (null) or the
        // generation we hold is already stale and enqueue refuses it. The other order could pair a new generation with an old owner.
        val g = generation
        return if (owner != null) g else null
    }

    fun sessionStillActive(): Boolean = sessionActive()

    private val _actions = MutableStateFlow<List<QueuedAction>>(emptyList())
    val actions: StateFlow<List<QueuedAction>> = _actions.asStateFlow()

    private val _rejections = MutableStateFlow<List<QueueRejection>>(emptyList())

    /** Actions given up on and not yet shown. The UI shows them once and calls [consumeRejections]. */
    val rejections: StateFlow<List<QueueRejection>> = _rejections.asStateFlow()

    val isOpen: Boolean get() = owner != null

    fun hasPending(incidentId: String): Boolean = _actions.value.any { it.incidentId == incidentId }

    /** T-405: some queued action waits for the one with [key] ([QueuedAction.after]). */
    fun hasDependents(key: String): Boolean = _actions.value.any { it.after == key }

    /**
     * Binds the queue to [newOwner] and loads its file. A file written for another owner (or unreadable) is deleted, not
     * loaded. Calling it again for the same owner changes nothing.
     */
    suspend fun open(newOwner: QueueOwner) {
        lock.withLock {
            if (owner == newOwner) return
            bump()
            owner = null
            _actions.value = emptyList()
            _rejections.value = emptyList()
            val loaded = load(newOwner)
            owner = newOwner
            _actions.value = loaded.actions
            _rejections.value = loaded.skipped
        }
    }

    /** Sign-out or expiry: forget everything and delete the file. Cannot be cancelled half way. */
    suspend fun close() {
        withContext(NonCancellable) {
            lock.withLock {
                val old = owner
                bump()
                owner = null
                _actions.value = emptyList()
                _rejections.value = emptyList()
                try {
                    storage.clear()
                } catch (e: Exception) {
                    // The file could not be deleted: overwrite it with an empty snapshot so the old actions are gone anyway.
                    if (old != null) {
                        try {
                            persist(old, emptyList())
                        } catch (e2: Exception) {
                            // Still there: it belongs to the old owner and is discarded when another owner opens.
                        }
                    }
                }
            }
        }
    }

    /**
     * Saves a new action behind everything already queued. [action.attempts] is reset.
     * [expectedGeneration] is [session] as it was when the caller started: if the owner changed meanwhile (sign-out, another
     * account) the action belongs to the old session and is refused with [EnqueueResult.Closed].
     */
    suspend fun enqueue(action: QueuedAction, expectedGeneration: Long): EnqueueResult = lock.withLock {
        val current = owner ?: return@withLock EnqueueResult.Closed
        if (generation != expectedGeneration) return@withLock EnqueueResult.Closed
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
        _rejections.update { list -> list.filterNot { it.key in keys } }
    }

    /**
     * Sends what can be sent, in order per incident. One flush at a time. Returns early with [FlushResult.AuthEnded]
     * when the server no longer accepts the session.
     */
    suspend fun flush(send: suspend (QueuedAction) -> Unit): FlushResult = flushChecked {
        send(it)
        true
    }

    /**
     * [flush] where [send] also answers whether the action took effect (T-405: an escalation that paged nobody answers false). An
     * action without effect is removed like a sent one, but the actions that depend on it ([QueuedAction.after]) are dropped with it
     * and reported ([RejectReason.NO_ESCALATION]).
     */
    suspend fun flushChecked(send: suspend (QueuedAction) -> Boolean): FlushResult = flushLock.withLock {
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
            var effect = true
            val outcome = try {
                effect = send(next)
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
                    if (!finish(gen, next, null, null, dropDependents = !effect)) return@withLock FlushResult.Closed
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
                SendOutcome.AuthEnded -> {
                    if (!sessionActive()) return@withLock FlushResult.AuthEnded
                    // Still signed in: this one action is refused with a 401-type answer. It must not block the queue.
                    held += next.incidentId
                    if (!countAttempt(gen, next)) return@withLock FlushResult.Closed
                }
            }
        }
        if (lock.withLock { generation != gen }) FlushResult.Closed else FlushResult.Done(sent, _actions.value.size)
    }

    // ---- internals, all under [lock] and checked against the generation ----

    /**
     * Removes [action]; with a [reason] it is also reported. A given-up action ([reason]) or one without effect ([dropDependents])
     * takes the actions that depend on it along, each reported as [RejectReason.NO_ESCALATION]. False when the queue was closed
     * meanwhile (nothing is written).
     */
    private suspend fun finish(gen: Long, action: QueuedAction, reason: RejectReason?, code: ApiErrorCode?, dropDependents: Boolean = false): Boolean =
        lock.withLock {
            val current = owner
            if (generation != gen || current == null) return@withLock false
            val dependents = if (reason != null || dropDependents) dependentsOf(action.key, _actions.value) else emptyList()
            val gone = dependents.mapTo(HashSet()) { it.key } + action.key
            val next = _actions.value.filterNot { it.key in gone }
            persistQuietly(current, next)
            _actions.value = next
            val reported = ArrayList<QueueRejection>()
            if (reason != null) reported += QueueRejection(action.key, action.incidentId, action.kind, reason, code, action.text)
            dependents.forEach { reported += QueueRejection(it.key, it.incidentId, it.kind, RejectReason.NO_ESCALATION, null, it.text) }
            if (reported.isNotEmpty()) _rejections.update { it + reported }
            true
        }

    /** One more failed attempt; at the cap the action is dropped and reported. False when closed meanwhile. */
    private suspend fun countAttempt(gen: Long, action: QueuedAction): Boolean =
        lock.withLock {
            val current = owner
            if (generation != gen || current == null) return@withLock false
            val attempts = action.attempts + 1
            if (attempts >= maxAttempts) {
                val dependents = dependentsOf(action.key, _actions.value)
                val gone = dependents.mapTo(HashSet()) { it.key } + action.key
                val next = _actions.value.filterNot { it.key in gone }
                persistQuietly(current, next)
                _actions.value = next
                _rejections.update { list ->
                    list + QueueRejection(action.key, action.incidentId, action.kind, RejectReason.TOO_MANY_ATTEMPTS, null, action.text) +
                        dependents.map { QueueRejection(it.key, it.incidentId, it.kind, RejectReason.NO_ESCALATION, null, it.text) }
                }
            } else {
                val next = _actions.value.map { if (it.key == action.key) it.copy(attempts = attempts) else it }
                persistQuietly(current, next)
                _actions.value = next
            }
            true
        }

    /** The actions in [list] that depend on [key], directly or through another dependent, in queue order. */
    private fun dependentsOf(key: String, list: List<QueuedAction>): List<QueuedAction> {
        val keys = hashSetOf(key)
        val out = ArrayList<QueuedAction>()
        for (a in list) {
            val parent = a.after ?: continue
            if (parent in keys && a.key !in keys) {
                keys += a.key
                out += a
            }
        }
        return out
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

    private class Loaded(val actions: List<QueuedAction>, val skipped: List<QueueRejection>)

    /**
     * Reads the file. A file of another owner, a future version or one that is not even an object is deleted and gives an empty
     * queue. Inside a good file each action is decoded on its own: one that cannot be read is skipped and reported once (with its
     * note text when that can be found), the others are kept.
     */
    private suspend fun load(forOwner: QueueOwner): Loaded {
        val none = Loaded(emptyList(), emptyList())
        val raw: String? = try {
            storage.read()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return none
        }
        if (raw == null) return none
        val root = try {
            CODEC.parseToJsonElement(raw) as? JsonObject
        } catch (e: Exception) {
            null
        }
        val fileOwner = try {
            if (root == null) null else CODEC.decodeFromJsonElement(QueueOwner.serializer(), root["owner"] ?: JsonNull)
        } catch (e: Exception) {
            null
        }
        val version = (root?.get("v") as? JsonPrimitive)?.intOrNull ?: 1
        val list = root?.get("actions") as? JsonArray
        if (root == null || fileOwner != forOwner || version != 1 || list == null) {
            try {
                storage.clear()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // discarded in memory anyway
            }
            return none
        }
        val good = ArrayList<QueuedAction>()
        val skipped = ArrayList<QueueRejection>()
        // Keys of actions dropped here: an action that depends on one of them (T-405) is dropped too, never sent without it.
        val dropped = HashSet<String>()
        for ((index, element) in list.withIndex()) {
            val a = try {
                CODEC.decodeFromJsonElement(QueuedAction.serializer(), element)
            } catch (e: Exception) {
                null
            }
            if (a != null) {
                // Dropped on load, but never silently: an empty key or id, a duplicate key, or one over the cap is reported once.
                val problem = when {
                    a.key.isEmpty() || a.incidentId.isEmpty() -> "invalid"
                    good.any { it.key == a.key } -> "duplicate"
                    good.size >= maxActions -> "overflow"
                    a.after != null && a.after in dropped -> "orphan"
                    else -> null
                }
                if (problem == "invalid" || problem == "overflow" || problem == "orphan") dropped += a.key
                if (problem == "orphan") {
                    skipped += QueueRejection("$problem-$index-${a.key}", a.incidentId, a.kind, RejectReason.NO_ESCALATION, null, a.text)
                } else if (problem == null) {
                    good += a
                } else {
                    // A unique key per report: the list of rejections is keyed by it.
                    skipped += QueueRejection(
                        "$problem-$index-${a.key}", a.incidentId, a.kind, RejectReason.INVALID, ApiErrorCode.VALIDATION_FAILED, a.text,
                    )
                }
            } else {
                val obj = element as? JsonObject
                val kind = IncidentAction.entries.firstOrNull { it.name == (obj?.get("kind") as? JsonPrimitive)?.contentOrNull }
                val text = (obj?.get("text") as? JsonPrimitive)?.contentOrNull
                val stored = (obj?.get("key") as? JsonPrimitive)?.contentOrNull
                if (stored != null) dropped += stored
                val key = stored ?: "unreadable-$index"
                skipped += QueueRejection(key, (obj?.get("incidentId") as? JsonPrimitive)?.contentOrNull.orEmpty(), kind, RejectReason.INVALID, ApiErrorCode.VALIDATION_FAILED, text)
            }
        }
        if (skipped.isNotEmpty() || good.size != list.size) persistQuietly(forOwner, good)
        return Loaded(good, skipped)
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
            e.code == ApiErrorCode.UNKNOWN && (e.httpStatus >= 500 || e.httpStatus == 408) -> SendOutcome.Transient(countsAsAttempt = true)
            else -> SendOutcome.Rejected(e.code)
        }
    }
}
