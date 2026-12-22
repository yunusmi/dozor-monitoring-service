package dev.dozor.alerts

import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiPaths
import dev.dozor.incidents.AckBody
import dev.dozor.incidents.ActionOutcome
import dev.dozor.incidents.ActionSource
import dev.dozor.incidents.EscalateBody
import dev.dozor.incidents.HttpIncidentsSource
import dev.dozor.incidents.IncidentAction
import dev.dozor.incidents.SnoozeBody
import dev.dozor.incidents.queue.OfflineQueue
import dev.dozor.incidents.queue.SendOutcome
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID

/** What a button needs to act: carried in the extras of the notification and of the D1 activity. */
data class ActionTarget(
    val incidentId: String,
    val number: Long,
    val actionToken: String?,
    /** The level the push was built at, when the server sends it (see [IncidentPush.escalationLevel]). */
    val escalationLevel: Int?,
    /** When this device received the page ([IncidentPush.receivedAtMillis]); null: unknown, so never acted on with a session. */
    val receivedAtMillis: Long? = null,
    /** Whom the page was sent to ([IncidentPush.recipient]); null: nobody's, so never acted on ([RecipientGuard]). */
    val recipient: String? = null,
    /** The company of the page ([IncidentPush.org], T-415): the session path acts there. Null: the company chosen in the app. */
    val org: String? = null,
) {
    override fun toString(): String = "ActionTarget(token=${if (actionToken != null) "***" else "none"})"

    companion object {
        fun of(push: IncidentPush) =
            ActionTarget(
                push.incidentId, push.number, push.actionToken, push.escalationLevel, push.receivedAtMillis, push.recipient, push.org,
            )
    }
}

/** The body of one action request; exactly the contract fields. */
sealed interface ActionBody {
    data class Ack(val body: AckBody) : ActionBody

    /** Null body: no `expect_level` (the server then behaves as before T-232). */
    data class Escalate(val body: EscalateBody?) : ActionBody

    data class Snooze(val body: SnoozeBody) : ActionBody
}

data class ActionRequest(val path: String, val body: ActionBody)

/** Button to request. Pure: unit-tested. */
object AlertRequests {
    fun kindOf(action: AlertAction): IncidentAction = when (action) {
        AlertAction.ACK -> IncidentAction.ACK
        AlertAction.ESCALATE -> IncidentAction.ESCALATE
        AlertAction.SNOOZE -> IncidentAction.SNOOZE
    }

    /** Throws IllegalArgumentException for an id that is not a plain id, or minutes outside the contract's 1..1440. */
    fun of(action: AlertAction, incidentId: String, expectLevel: Int?, snoozeMinutes: Int = AlertRouting.SNOOZE_MINUTES): ActionRequest {
        val path = ApiPaths.incident(incidentId, "/" + HttpIncidentsSource.pathOf(kindOf(action)))
        val body = when (action) {
            AlertAction.ACK -> ActionBody.Ack(AckBody(ActionSource.ANDROID.wire))
            AlertAction.ESCALATE -> ActionBody.Escalate(expectLevel?.let { EscalateBody(it) })
            AlertAction.SNOOZE -> {
                require(snoozeMinutes in 1..HttpIncidentsSource.MAX_SNOOZE_MINUTES) { "snooze minutes" }
                ActionBody.Snooze(SnoozeBody(snoozeMinutes))
            }
        }
        return ActionRequest(path, body)
    }
}

/** Sends one action with the push's one-time token as the Bearer. Every failure is an [ApiException]. */
fun interface TokenActionSender {
    suspend fun send(request: ActionRequest, token: String, idempotencyKey: String)
}

/**
 * [apiFor] gives a client whose only credential is the action token. It must NOT be the session's client: a 401 on a
 * spent token would otherwise make the session refresh, or end it.
 */
class HttpTokenActionSender(private val apiFor: (token: String) -> ApiClient) : TokenActionSender {
    override suspend fun send(request: ActionRequest, token: String, idempotencyKey: String) {
        val api = apiFor(token)
        when (val b = request.body) {
            is ActionBody.Ack -> api.postUnit(request.path, b.body, AckBody.serializer(), idempotencyKey = idempotencyKey)
            is ActionBody.Escalate -> {
                val body = b.body
                if (body == null) api.postEmptyUnit(request.path, idempotencyKey = idempotencyKey)
                else api.postUnit(request.path, body, EscalateBody.serializer(), idempotencyKey = idempotencyKey)
            }
            is ActionBody.Snooze -> api.postUnit(request.path, b.body, SnoozeBody.serializer(), idempotencyKey = idempotencyKey)
        }
    }
}

/** What the incident looks like to the signed-in session right now (`GET /incidents/{id}`). */
data class IncidentSnapshot(val escalationLevel: Int, val open: Boolean)

/**
 * The signed-in session's way to act: the same path (and offline queue) the incident screens use. [org] is the company of the page
 * (T-415, [ActionTarget.org]): its requests carry it as `X-Dozor-Org`, whatever company is chosen in the app. Null (a page of a
 * server before T-415): the chosen company.
 */
interface SessionActions {
    /** Who is signed in, and against which API origin; null when nobody. Reads the stored session first in a cold process. */
    suspend fun owner(): SessionOwner?

    /** Throws [ApiException]. */
    suspend fun lookup(incidentId: String, org: String?): IncidentSnapshot

    suspend fun perform(action: AlertAction, incidentId: String, expectLevel: Int?, snoozeMinutes: Int, org: String?): ActionOutcome
}

/** The signed-in account as the session fallback sees it. */
data class SessionOwner(val userId: String, val origin: String)

/**
 * Whom this device's pushes are addressed to: the account (and API origin) of the last successful `POST /me/devices`, and since when
 * ([sinceMillis], this device's clock). Moves only when the account or the origin changes, not when `critical_allowed` does.
 */
data class DeviceOwner(val userId: String, val origin: String, val sinceMillis: Long)

/**
 * May a button fall back to the signed-in session? Only for the account the device is registered to, at the same origin, and only
 * for a page that arrived after that registration: a page of user A must never be acted on with user B's session (A signed out,
 * B signed in on the same phone, A's token expired). Pure: unit-tested. It comes after [RecipientGuard] (the page names the signed-in
 * account, T-314/T-317), which alone already stops a page of A that arrives after B registered.
 */
object FallbackGuard {
    fun allows(current: SessionOwner?, device: DeviceOwner?, receivedAtMillis: Long?): Boolean =
        current != null && device != null && receivedAtMillis != null &&
            current.userId == device.userId && current.origin == device.origin && receivedAtMillis >= device.sinceMillis
}

/** The end of one press, for the notification text and the D1 screen. */
sealed interface AlertResult {
    /** The server accepted it. */
    data class Done(val viaToken: Boolean) : AlertResult

    /** No connection: saved in the offline queue of the session, goes out by itself. */
    data object Queued : AlertResult

    /** The incident is already resolved: nothing to do. */
    data object AlreadyResolved : AlertResult

    /** The server refused it (already taken, a role that may not act, ...). */
    data class Refused(val code: ApiErrorCode) : AlertResult

    /**
     * Nothing was sent: the page is not the signed-in account's (another recipient, no recipient, nobody signed in), or its token
     * did not work and the session may not act for this page.
     */
    data object SignInNeeded : AlertResult

    /** No answer to the token, and the session may not queue it for this page. */
    data object Offline : AlertResult

    /** It cannot be done safely from here (an escalation whose level is unknown): the incident screen can. */
    data object OpenApp : AlertResult

    /** The offline queue could not save it. */
    data object NotSaved : AlertResult
}

/** What a failed token request means. Pure: unit-tested. */
sealed interface TokenNext {
    /** A 2xx with an unreadable body: it was done. */
    data object Done : TokenNext

    /** 401 token_invalid / token_expired (used, expired, another incident): try the signed-in session. */
    data object UseSession : TokenNext

    /** No answer or a busy server: the session's queue can carry it. */
    data object Transient : TokenNext

    /** The server refused the action itself; the session would get the same answer. */
    data class Refused(val code: ApiErrorCode) : TokenNext

    companion object {
        fun of(e: ApiException): TokenNext = when (val o = OfflineQueue.classify(e)) {
            SendOutcome.Sent -> Done
            SendOutcome.AuthEnded -> UseSession
            is SendOutcome.Transient -> Transient
            is SendOutcome.Rejected -> Refused(o.code)
            SendOutcome.Invalid -> Refused(ApiErrorCode.VALIDATION_FAILED)
        }
    }
}

/**
 * One press of Ack, Escalate or Snooze, from the notification (D2) or the full-screen alert (D1):
 *  0. only for the account the page was sent to ([RecipientGuard], T-317): a page of another account, one without a recipient, or
 *     a press with nobody signed in sends nothing at all (not even its own token) and answers "sign in";
 *  1. with the push's action token, when it has one that was not used yet: works without opening the app;
 *  2. if the token is refused as a credential (401 token_invalid / token_expired) or there was no answer, with the signed-in
 *     session through [SessionActions] (which queues the action when offline);
 *  3. a refusal of the action itself is final.
 * A token is marked spent BEFORE it is sent: the server burns it on first use whatever the outcome, so it is never sent twice.
 * The session is used only when [FallbackGuard] allows it for this page, and only if the signed-in account is still the one read at
 * the start of the press. The token request and the level lookup are each bounded ([tokenTimeoutMillis], [lookupTimeoutMillis]);
 * the session step ([SessionActions.perform]: its own request, then its offline queue) is NOT bounded here, by design: cutting it
 * could lose an action or leave it unknown whether it was queued. So a press usually ends within a few seconds, but on a slow network
 * it can outlast the receiver's time (see [AlertActionReceiver]).
 *
 * Escalation pages people, so it is guarded (T-289): the request carries `expect_level`, the level the person saw. The level is
 * taken from the push if it has one, else read with the session BEFORE anything is sent (read after a lost answer it could already
 * be the new level, and a fallback would then escalate twice). Without a known level, escalation goes only through the token (one
 * use, so a repeat cannot page a second level) and never through the session or its queue.
 */
class AlertActionHandler(
    private val tokens: TokenActionSender,
    private val session: SessionActions,
    private val spent: SpentTokens,
    /** Whom the device is registered to ([DeviceOwner]); null before the first successful registration. */
    private val deviceOwner: () -> DeviceOwner?,
    private val newKey: () -> String = { UUID.randomUUID().toString() },
    private val snoozeMinutes: Int = AlertRouting.SNOOZE_MINUTES,
    private val tokenTimeoutMillis: Long = STEP_TIMEOUT_MILLIS,
    private val lookupTimeoutMillis: Long = STEP_TIMEOUT_MILLIS,
) {
    suspend fun handle(target: ActionTarget, action: AlertAction): AlertResult {
        val owner = try {
            session.owner()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            null
        }
        // Not this account's page (or nobody signed in): nothing leaves the phone, the token stays unspent.
        if (owner == null || !RecipientGuard.mine(target.recipient, owner.userId)) return AlertResult.SignInNeeded
        val mayUseSession = FallbackGuard.allows(owner, deviceOwner(), target.receivedAtMillis)

        var level = if (action == AlertAction.ESCALATE) target.escalationLevel else null
        if (action == AlertAction.ESCALATE && level == null && mayUseSession) {
            try {
                // null: no answer in time, the level stays unknown
                val snapshot = withTimeoutOrNull(lookupTimeoutMillis) { session.lookup(target.incidentId, target.org) }
                if (snapshot != null) {
                    if (!snapshot.open) return AlertResult.AlreadyResolved
                    level = snapshot.escalationLevel
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                // unknown level: the token alone may still escalate
            } catch (e: IllegalArgumentException) {
                return AlertResult.Refused(ApiErrorCode.VALIDATION_FAILED)
            }
        }

        val request = try {
            AlertRequests.of(action, target.incidentId, level, snoozeMinutes)
        } catch (e: IllegalArgumentException) {
            return AlertResult.Refused(ApiErrorCode.VALIDATION_FAILED)
        }

        var transient = false
        // One step: two presses of the same page cannot both send its token.
        val token = target.actionToken?.takeIf { spent.addIfAbsent(it) }
        if (token != null) {
            val next = try {
                // null: no answer in time (the request may or may not have reached the server; every fallback is guarded)
                withTimeoutOrNull(tokenTimeoutMillis) {
                    tokens.send(request, token, newKey())
                    TokenNext.Done
                } ?: TokenNext.Transient
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                TokenNext.of(e)
            }
            when (next) {
                TokenNext.Done -> return AlertResult.Done(viaToken = true)
                is TokenNext.Refused -> return AlertResult.Refused(next.code)
                TokenNext.Transient -> transient = true
                TokenNext.UseSession -> Unit
            }
        }

        if (!mayUseSession) return if (transient) AlertResult.Offline else AlertResult.SignInNeeded
        if (action == AlertAction.ESCALATE && level == null) return AlertResult.OpenApp
        // The account may have changed while the token was on its way: the session acts only for the one read at the start.
        val still = try {
            session.owner()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            null
        }
        if (still != owner) return AlertResult.SignInNeeded

        // In the company of the page (T-415), not the one chosen in the app: under another company the incident is "not found".
        return when (val outcome = session.perform(action, target.incidentId, level, snoozeMinutes, target.org)) {
            ActionOutcome.Sent -> AlertResult.Done(viaToken = false)
            ActionOutcome.Queued -> AlertResult.Queued
            is ActionOutcome.Rejected -> AlertResult.Refused(outcome.code)
            ActionOutcome.NotSaved -> AlertResult.NotSaved
            ActionOutcome.SessionEnded -> AlertResult.SignInNeeded
        }
    }

    companion object {
        /**
         * About 4 s per bounded network step: lookup plus token stay inside the receiver's 9 s. The session step after them is not
         * bounded (see the class comment).
         */
        const val STEP_TIMEOUT_MILLIS = 3_500L
    }
}
