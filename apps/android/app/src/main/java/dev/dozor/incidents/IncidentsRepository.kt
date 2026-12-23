package dev.dozor.incidents

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.incidents.queue.EnqueueResult
import dev.dozor.incidents.queue.FlushResult
import dev.dozor.incidents.queue.OfflineQueue
import dev.dozor.incidents.queue.QueuedAction
import dev.dozor.incidents.queue.SendOutcome
import dev.dozor.services.ChartWindow
import dev.dozor.services.ResultBucket
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/** What happened to an action the user asked for. */
sealed interface ActionOutcome {
    /** The server accepted it. */
    data object Sent : ActionOutcome

    /** No connection (or the server is busy): saved, goes out by itself, in order. */
    data object Queued : ActionOutcome

    /** The server refused it and it was NOT saved: tell the user now. */
    data class Rejected(val code: ApiErrorCode) : ActionOutcome

    /** It could not be saved (queue full or the file is not writable): tell the user, nothing will be sent. */
    data object NotSaved : ActionOutcome

    /** The session is over. */
    data object SessionEnded : ActionOutcome
}

/**
 * The one place the screens go through to change an incident. It decides between sending now and queueing:
 *  - an incident that already has queued actions gets the new one queued BEHIND them (FIFO per incident), never sent past them;
 *  - a send that fails for a transient reason is queued with the SAME Idempotency-Key, so a request that did reach the server is not applied twice;
 *  - a refusal is returned to the caller at once and not queued.
 * Work runs on [scope], which outlives screens: leaving the screen mid-send does not lose track of the action.
 */
class IncidentsRepository(
    private val source: IncidentsSource,
    private val queue: OfflineQueue,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
    private val clock: () -> Long = System::currentTimeMillis,
    private val newKey: () -> String = { UUID.randomUUID().toString() },
    private val retryStartMillis: Long = 15_000,
    private val retryMaxMillis: Long = 120_000,
    /**
     * The company that is current when an action is taken (T-394); the action keeps it, see [QueuedAction.org]. Null: this repository
     * does not follow companies (tests of the queue alone); the app always passes one.
     */
    private val company: (() -> String?)? = null,
) {
    private val running = AtomicBoolean(false)
    private val incidentLocks = ConcurrentHashMap<String, Mutex>()

    @Volatile
    private var backoffMillis = retryStartMillis

    /** Earliest time a "connection is back" hint may flush again (backoff after a pass that sent nothing). */
    @Volatile
    private var nextAttemptAt = 0L

    suspend fun list(filter: IncidentFilter, userId: String, cursor: String?): IncidentPage = source.list(filter, userId, cursor)

    /** [org]: the company to read it in (an alert of another company, T-415); null: the current one. */
    suspend fun get(id: String, org: String? = null): IncidentDetail = source.get(id, org)

    /** T-398: the minutes of the incident's root check (the D4 sparkline). */
    suspend fun results(checkId: String, envId: String?, window: ChartWindow): List<ResultBucket> = source.results(checkId, envId, window)

    /**
     * T-398: publishes a status-page update now, never through the offline queue (see [StatusPageRules]). It goes to the company that
     * is current when pressed, so a switch after the press cannot move it. Runs on [scope] like [perform]: leaving the screen mid-send
     * does not lose the answer of the call.
     */
    suspend fun publishStatus(attempt: PendingStatus): StatusOutcome =
        scope.async {
            try {
                source.statusPage(attempt.incidentId, attempt.body(), attempt.key, company?.invoke())
                StatusOutcome.Published
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                StatusPageLogic.outcomeOf(e)
            }
        }.await()

    /** What is waiting to be sent (for the "waiting" notes on the screens). */
    val queued get() = queue.actions

    /** What the queue gave up on and the user has not seen yet. */
    val rejections get() = queue.rejections

    /** Moves when the session owner changes (sign-out, another account): view models drop what they show. */
    val sessionGeneration get() = queue.generationFlow

    fun consumeRejections(keys: Set<String>) = queue.consumeRejections(keys)

    /** A request just succeeded, so the connection is there: flush, but not before the backoff of the last failed pass is over. */
    fun connectionRestored() {
        if (queue.actions.value.isNotEmpty() && clock() >= nextAttemptAt) scope.launch { flushNow() }
    }

    /**
     * Actions of one incident run one at a time, so the "does it have queued actions" check and the send or enqueue that follows
     * cannot interleave with another action of the same incident (online FIFO).
     *
     * [org] is the company the action belongs to when the caller knows it better than the current one: an alert of another company
     * (T-415, the push names its company). Null: the current company.
     */
    suspend fun perform(
        kind: IncidentAction,
        incidentId: String,
        minutes: Int? = null,
        text: String? = null,
        expectLevel: Int? = null,
        org: String? = null,
    ): ActionOutcome =
        scope.async {
            incidentLocks.getOrPut(incidentId) { Mutex() }.withLock { performNow(kind, incidentId, minutes, text, expectLevel, org) }
        }.await()

    private suspend fun performNow(
        kind: IncidentAction,
        incidentId: String,
        minutes: Int?,
        text: String?,
        expectLevel: Int?,
        org: String?,
    ): ActionOutcome {
        val note = text?.trim()
        if (kind == IncidentAction.NOTE && (note.isNullOrEmpty() || note.length > HttpIncidentsSource.MAX_NOTE_LENGTH)) {
            return ActionOutcome.Rejected(ApiErrorCode.VALIDATION_FAILED)
        }
        if (kind == IncidentAction.SNOOZE && (minutes == null || minutes !in 1..HttpIncidentsSource.MAX_SNOOZE_MINUTES)) {
            return ActionOutcome.Rejected(ApiErrorCode.VALIDATION_FAILED)
        }
        val action = QueuedAction(
            key = newKey(),
            incidentId = incidentId,
            kind = kind,
            minutes = if (kind == IncidentAction.SNOOZE) minutes else null,
            text = if (kind == IncidentAction.NOTE) note else null,
            expectLevel = if (kind == IncidentAction.ESCALATE) expectLevel else null,
            createdAtMillis = clock(),
            org = org ?: company?.invoke(),
        )
        // The session this action belongs to. If the user signs out (or another account signs in) while it is on the wire, a
        // later enqueue is refused instead of landing in the next user's queue.
        val gen = queue.session() ?: return ActionOutcome.SessionEnded
        // Something for this incident is already waiting: stay behind it.
        if (queue.hasPending(incidentId)) return enqueue(action, gen)
        // No company known yet (an alert pressed right after a cold start, before /me/orgs answered, on a page that names none): the
        // client would refuse it unnamed. It waits in the queue like for a connection and goes out once a company is known (flushNow).
        if (action.org == null && company != null) return enqueue(action, gen)
        return try {
            source.send(action)
            ActionOutcome.Sent
        } catch (e: CancellationException) {
            throw e
        } catch (e: IllegalArgumentException) {
            ActionOutcome.Rejected(ApiErrorCode.VALIDATION_FAILED) // an id that is not a plain id never reaches the URL
        } catch (e: ApiException) {
            when (val outcome = OfflineQueue.classify(e)) {
                SendOutcome.Sent -> ActionOutcome.Sent
                is SendOutcome.Rejected -> ActionOutcome.Rejected(outcome.code)
                SendOutcome.Invalid -> ActionOutcome.Rejected(ApiErrorCode.VALIDATION_FAILED)
                is SendOutcome.Transient -> enqueue(action, gen)
                // Only "session ended" when it really did; a 401-type refusal of one action while signed in is just a refusal.
                SendOutcome.AuthEnded -> if (queue.sessionStillActive()) ActionOutcome.Rejected(e.code) else ActionOutcome.SessionEnded
            }
        }
    }

    /**
     * T-405 "Позвать на помощь" ([HelpRules]): the escalation with [expectLevel] (the level the screen shows), then [note], under the
     * same per-incident lock as [perform], so nothing of this incident runs between the two.
     *  - Online: the escalation is sent and its answer read ([HelpRules.effectOf]). Only when it paged the next level does the note
     *    follow through [performNow] (sent, or queued with its own key when the connection drops in between).
     *  - The escalation fails for a transient reason, an earlier action of the incident still waits, or no company is known yet: both
     *    are queued, the escalation first (FIFO) with the same key as the attempt, the note depending on it ([QueuedAction.after]):
     *    [flushNow] reads the escalation's answer the same way and the queue drops the note when it paged nobody or was given up.
     *  - A refusal of the escalation is returned at once; no note is written.
     *  - A call for help of this incident still queued ([HelpRules.pending]): nothing is done ([HelpOutcome.AlreadyWaiting]).
     */
    suspend fun callHelp(incidentId: String, expectLevel: Int, note: String, org: String? = null): HelpOutcome =
        scope.async {
            incidentLocks.getOrPut(incidentId) { Mutex() }.withLock { callHelpNow(incidentId, expectLevel, note, org) }
        }.await()

    private suspend fun callHelpNow(incidentId: String, expectLevel: Int, note: String, org: String?): HelpOutcome {
        val text = note.trim()
        if (text.isEmpty() || text.length > HttpIncidentsSource.MAX_NOTE_LENGTH || expectLevel < 0) {
            return HelpOutcome.Rejected(ApiErrorCode.VALIDATION_FAILED)
        }
        val owner = org ?: company?.invoke()
        val escalate = QueuedAction(
            key = newKey(), incidentId = incidentId, kind = IncidentAction.ESCALATE, minutes = null, text = null,
            expectLevel = expectLevel, createdAtMillis = clock(), org = owner,
        )
        val gen = queue.session() ?: return HelpOutcome.SessionEnded
        if (HelpRules.pending(queue.actions.value, incidentId)) return HelpOutcome.AlreadyWaiting
        if (queue.hasPending(incidentId) || (owner == null && company != null)) return enqueueHelp(escalate, text, gen)
        val level = try {
            source.escalate(escalate)
        } catch (e: CancellationException) {
            throw e
        } catch (e: IllegalArgumentException) {
            return HelpOutcome.Rejected(ApiErrorCode.VALIDATION_FAILED) // an id that is not a plain id never reaches the URL
        } catch (e: ApiException) {
            when (val outcome = OfflineQueue.classify(e)) {
                SendOutcome.Sent -> null // a 2xx whose answer could not be read: done, the level is unknown
                is SendOutcome.Rejected -> return HelpOutcome.Rejected(outcome.code)
                SendOutcome.Invalid -> return HelpOutcome.Rejected(ApiErrorCode.VALIDATION_FAILED)
                is SendOutcome.Transient -> return enqueueHelp(escalate, text, gen)
                SendOutcome.AuthEnded ->
                    return if (queue.sessionStillActive()) HelpOutcome.Rejected(e.code) else HelpOutcome.SessionEnded
            }
        }
        return when (val effect = HelpRules.effectOf(expectLevel, level)) {
            EscalationEffect.Paged -> HelpOutcome.Paged(noteFateOf(performNow(IncidentAction.NOTE, incidentId, null, text, null, owner)))
            EscalationEffect.NobodyPaged -> HelpOutcome.NobodyPaged
            is EscalationEffect.AlreadyAt -> HelpOutcome.AlreadyAtLevel(effect.level)
        }
    }

    /** The escalation, then the note behind it, depending on it. The note is not queued without its escalation. */
    private suspend fun enqueueHelp(escalate: QueuedAction, text: String, gen: Long): HelpOutcome =
        when (enqueue(escalate, gen)) {
            ActionOutcome.Queued -> {
                val note = QueuedAction(
                    key = newKey(), incidentId = escalate.incidentId, kind = IncidentAction.NOTE, minutes = null, text = text,
                    expectLevel = null, createdAtMillis = clock(), org = escalate.org, after = escalate.key,
                )
                HelpOutcome.Queued(noteSaved = enqueue(note, gen) == ActionOutcome.Queued)
            }
            ActionOutcome.NotSaved -> HelpOutcome.NotSaved
            ActionOutcome.SessionEnded -> HelpOutcome.SessionEnded
            ActionOutcome.Sent, is ActionOutcome.Rejected -> HelpOutcome.NotSaved // enqueue answers neither
        }

    private suspend fun enqueue(action: QueuedAction, gen: Long): ActionOutcome =
        when (queue.enqueue(action, gen)) {
            EnqueueResult.Queued -> {
                nextAttemptAt = maxOf(nextAttemptAt, clock() + backoffMillis)
                kick()
                ActionOutcome.Queued
            }
            EnqueueResult.Full, EnqueueResult.StorageFailed -> ActionOutcome.NotSaved
            EnqueueResult.Closed -> ActionOutcome.SessionEnded
        }

    /** Tries the queue now. A pass that sends nothing doubles the backoff; any progress resets it. */
    suspend fun flushNow(): FlushResult {
        val result = queue.flushChecked { action ->
            // An action of a file written before T-394 has no company and goes out with the current one. Right after a start the
            // company list may not be read yet: wait like for a connection (not counted, the age cap still applies) instead of
            // letting the client refuse it, which would drop the action.
            if (action.org == null && company != null && company.invoke() == null) throw ApiException(ApiErrorCode.NETWORK)
            val expect = action.expectLevel
            if (action.kind == IncidentAction.ESCALATE && expect != null && queue.hasDependents(action.key)) {
                // T-405: the escalation of a call for help; its note follows only when it paged the next level.
                HelpRules.effectOf(expect, source.escalate(action)) == EscalationEffect.Paged
            } else {
                source.send(action)
                true
            }
        }
        if (result is FlushResult.Done && result.remaining > 0 && result.sent == 0) {
            backoffMillis = (backoffMillis * 2).coerceAtMost(retryMaxMillis)
            nextAttemptAt = clock() + backoffMillis
        } else {
            backoffMillis = retryStartMillis
            nextAttemptAt = 0L
        }
        return result
    }

    /**
     * Starts the background retry: wait, flush, wait longer, until the queue is empty or the session ends. Only one loop runs
     * (an atomic flag); when a loop ends because the queue looked empty, it checks once more AFTER releasing the flag, so an
     * action enqueued in that gap starts a new loop instead of waiting for the next kick. [immediately] flushes first (a session
     * just started with actions left from the last run).
     */
    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class, kotlinx.coroutines.DelicateCoroutinesApi::class)
    fun kick(immediately: Boolean = false) {
        if (!running.compareAndSet(false, true)) return
        // ATOMIC: the body (and its finally) always starts, even if the scope is cancelled before the first dispatch,
        // so the flag is never left set by a launch that never ran.
        scope.launch(start = CoroutineStart.ATOMIC) {
            var emptied = false
            try {
                var first = immediately
                while (true) {
                    if (queue.actions.value.isEmpty()) {
                        emptied = true
                        break
                    }
                    if (!first) delay(backoffMillis)
                    first = false
                    val result = flushNow()
                    if (result == FlushResult.AuthEnded || result == FlushResult.Closed) break
                }
            } finally {
                running.set(false)
            }
            if (emptied && queue.actions.value.isNotEmpty()) kick()
        }
    }
}
