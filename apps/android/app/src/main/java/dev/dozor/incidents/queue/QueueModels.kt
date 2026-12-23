package dev.dozor.incidents.queue

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.incidents.IncidentAction
import kotlinx.serialization.Serializable

/**
 * Who the queue belongs to: the region of the session and the user id. A queue file written for one owner is never
 * read by another (sign-out, a different account, a different region).
 */
@Serializable
data class QueueOwner(val region: String, val userId: String) {
    override fun toString(): String = "QueueOwner($region)"
}

/**
 * One action the user took that could not be sent yet. [key] is its `Idempotency-Key` and never changes, so a send that
 * reached the server but whose answer was lost is de-duplicated when it is sent again.
 * Holds the user's own words (a note) but no secrets: no tokens, no passwords.
 */
@Serializable
data class QueuedAction(
    val key: String,
    val incidentId: String,
    val kind: IncidentAction,
    val minutes: Int? = null,
    val text: String? = null,
    val createdAtMillis: Long,
    /** Failed sends that count against the cap (the server answered with a transient error). */
    val attempts: Int = 0,
    /** For ESCALATE: the level the user saw, sent as `expect_level` so a retry cannot page a second level. Null: no guard. */
    val expectLevel: Int? = null,
    /**
     * The company the action was taken in (T-394): it is sent with that `X-Dozor-Org` even after the person switched company, since
     * its incident belongs there. Null in files written before T-394: such an action goes out with the company that is current then.
     */
    val org: String? = null,
    /**
     * T-405: the key of the action this one depends on (the note of "Позвать на помощь" depends on its escalation). It goes out only
     * after that one was sent and took effect: when the queue gives the other one up (refused, expired, too many attempts, damaged)
     * or it took no effect ([OfflineQueue.flushChecked]), this one is dropped with it and reported ([RejectReason.NO_ESCALATION]).
     * The other one no longer queued means it went out. Null: depends on nothing (every action before T-405).
     */
    val after: String? = null,
) {
    override fun toString(): String = "QueuedAction($kind, attempts=$attempts)"
}

/** What is written to the file. [v] lets a later version change the shape. */
@Serializable
data class QueueSnapshot(val v: Int = 1, val owner: QueueOwner, val actions: List<QueuedAction>)

/** [NO_ESCALATION] (T-405): the action depended on an escalation ([QueuedAction.after]) that was given up on or paged nobody. */
enum class RejectReason { SERVER_REFUSED, TOO_MANY_ATTEMPTS, EXPIRED, INVALID, NO_ESCALATION }

/** An action the queue gave up on. Shown to the user once, with the note text so a long note is not lost silently. */
data class QueueRejection(
    val key: String,
    val incidentId: String,
    /** Null when the stored action was too damaged to tell. */
    val kind: IncidentAction?,
    val reason: RejectReason,
    val code: ApiErrorCode?,
    val noteText: String?,
) {
    override fun toString(): String = "QueueRejection($kind, $reason)"
}

sealed interface EnqueueResult {
    data object Queued : EnqueueResult

    /** The queue holds its maximum: the action was NOT saved and the user must be told. */
    data object Full : EnqueueResult

    /** No session owns the queue (signed out): nothing is saved. */
    data object Closed : EnqueueResult

    /** The file could not be written: the action was NOT saved. */
    data object StorageFailed : EnqueueResult
}

sealed interface FlushResult {
    /** Everything that could be sent was; [remaining] are still queued (a transient failure, or none). */
    data class Done(val sent: Int, val remaining: Int) : FlushResult

    /** The session is no longer accepted by the server; the queue was left alone. */
    data object AuthEnded : FlushResult

    /** The queue is closed (signed out), or it was closed while flushing. */
    data object Closed : FlushResult
}

/** What a failed send means for the action. Pure mapping, see [classify]. */
sealed interface SendOutcome {
    data object Sent : SendOutcome

    /** The server will never accept this action: drop it and tell the user. */
    data class Rejected(val code: ApiErrorCode) : SendOutcome

    /** The stored action itself is damaged and can never be sent. */
    data object Invalid : SendOutcome

    /** Try again later. [countsAsAttempt] is false when no answer came at all (offline). */
    data class Transient(val countsAsAttempt: Boolean) : SendOutcome

    /** Not signed in any more: keep the queue, the session owner closes it. */
    data object AuthEnded : SendOutcome
}
