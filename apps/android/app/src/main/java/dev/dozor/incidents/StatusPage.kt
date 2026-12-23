package dev.dozor.incidents

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.company.CompanyRole
import dev.dozor.core.company.EnvScope
import dev.dozor.core.offline.OfflineStatus
import kotlinx.serialization.Serializable

/**
 * T-398, D4 "Обновить статус-страницу": `POST /incidents/{id}/status-page {state, message}` (contract `IncidentStatusPageRequest`,
 * strict: exactly these two keys; answers the created event, which the app ignores: a 2xx is success). Role engineer and up, action
 * `status_page.manage`; the server decides.
 *
 * The update is public (visitors of the status page read it), so it is NOT put in the offline queue of T-111: an update published
 * minutes late would tell the public something that is no longer true. It is offered only while the screen shows the server's own
 * answer (never on the offline stand-in of T-397, never while the last refresh found no connection), and an answer that is not a
 * definite yes or no keeps the frozen body and its `Idempotency-Key`, so pressing again cannot publish twice.
 */
enum class StatusPageState(val wire: String) {
    INVESTIGATING("investigating"),
    IDENTIFIED("identified"),
    MONITORING("monitoring"),
    RESOLVED("resolved"),
    // `maintenance` is in the contract too; the web incident screen does not offer it for an incident, neither does the app.
}

@Serializable
data class StatusPageBody(val state: String, val message: String) {
    /** The message is the person's own words: never printed. */
    override fun toString(): String = "StatusPageBody($state, ***)"
}

/** What a typed message is worth. */
sealed interface StatusMessage {
    /** Ready to send: line endings normalised to LF, trimmed. */
    data class Ok(val text: String) : StatusMessage

    data object Empty : StatusMessage

    data object TooLong : StatusMessage

    /** Control or invisible characters (the web rule of `text.ts`): they hide or reorder what the public reads. */
    data object Forbidden : StatusMessage
}

object StatusPageRules {
    /** `text(4000)` of the contract, counted in UTF-16 units here (never more than the server counts). */
    const val MAX_MESSAGE = 4000

    fun check(raw: String): StatusMessage {
        val text = raw.replace("\r\n", "\n").replace('\r', '\n').trim()
        if (text.isEmpty()) return StatusMessage.Empty
        if (text.length > MAX_MESSAGE) return StatusMessage.TooLong
        var i = 0
        while (i < text.length) {
            val cp = text.codePointAt(i)
            if (isForbidden(cp)) return StatusMessage.Forbidden
            i += Character.charCount(cp)
        }
        return StatusMessage.Ok(text)
    }

    /** Line breaks and tabs are allowed (a multi-line field); C0/C1 controls, zero-width and directional marks, BOM are not. */
    fun isForbidden(cp: Int): Boolean {
        if (cp == 0x0a || cp == 0x09) return false
        if (cp <= 0x1f || cp in 0x7f..0x9f) return true
        if (cp in 0x200b..0x200f) return true
        if (cp == 0x2028 || cp == 0x2029) return true
        if (cp in 0x202a..0x202e) return true
        if (cp in 0x2060..0x206f) return true
        return cp == 0xfeff
    }

    /**
     * Who may publish (web `rules.ts`, `allowedActions`): engineer, admin or owner, with every environment (`env_scope` null). The
     * page is a company-level object covering the service's other environments too, so a member limited to some environments is never
     * offered it; an unknown role or scope offers nothing. The server decides again (`status_page.manage`).
     */
    fun permitted(role: CompanyRole, scope: EnvScope): Boolean =
        (role == CompanyRole.OWNER || role == CompanyRole.ADMIN || role == CompanyRole.ENGINEER) && scope == EnvScope.All

    /**
     * The sheet offers it for an open incident (a resolved one is closed on the page by the incident itself, as on the web) while the
     * screen shows this moment's answer of the server: not the offline stand-in ([partial]) and not after a refresh that found no
     * connection ([lastError]).
     */
    fun offered(incident: Incident, partial: Boolean, lastError: ApiErrorCode?): Boolean =
        incident.status != IncidentStatus.RESOLVED && !partial && !OfflineStatus.isNoConnection(lastError)
}

/** One publish attempt: its frozen body and key. A retry of the same incident, state and text sends exactly these again. */
data class PendingStatus(val incidentId: String, val state: StatusPageState, val message: String, val key: String) {
    fun body(): StatusPageBody = StatusPageBody(state.wire, message)

    override fun toString(): String = "PendingStatus($incidentId, $state, ***)"
}

sealed interface StatusOutcome {
    data object Published : StatusOutcome

    /** A definite no: nothing was published. */
    data class Refused(val code: ApiErrorCode) : StatusOutcome

    /** No definite answer (no connection, timeout, 5xx, 408, the first try still running): it may be on the page already. */
    data class Unknown(val code: ApiErrorCode) : StatusOutcome
}

object StatusPageLogic {
    /** The pending attempt when it is the same update, else a new one with a new key. */
    fun attempt(pending: PendingStatus?, incidentId: String, state: StatusPageState, message: String, newKey: () -> String): PendingStatus =
        pending?.takeIf { it.incidentId == incidentId && it.state == state && it.message == message }
            ?: PendingStatus(incidentId, state, message, newKey())

    /**
     * A definite refusal: an answered 4xx except 408 and `idempotency_in_progress`, or a local refusal before sending (status 0,
     * `validation_failed`: a malformed id, no company; `unsupported`: a source without the call). The M4 rule
     * (`ServiceDetailLogic.isRefusal`) plus the last one.
     */
    fun isRefusal(e: ApiException): Boolean =
        (e.httpStatus in 400..499 && e.httpStatus != 408 && e.code != ApiErrorCode.IDEMPOTENCY_IN_PROGRESS) ||
            (e.httpStatus == 0 && (e.code == ApiErrorCode.VALIDATION_FAILED || e.code == ApiErrorCode.UNSUPPORTED))

    fun outcomeOf(e: ApiException): StatusOutcome = if (isRefusal(e)) StatusOutcome.Refused(e.code) else StatusOutcome.Unknown(e.code)

    /** Kept only after an answer that was not definite: the next press resends it with the same key. */
    fun pendingAfter(outcome: StatusOutcome, attempt: PendingStatus): PendingStatus? =
        if (outcome is StatusOutcome.Unknown) attempt else null
}
