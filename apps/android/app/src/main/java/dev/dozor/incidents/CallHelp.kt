package dev.dozor.incidents

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.company.CompanyRole
import dev.dozor.core.company.EnvScope
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull

/**
 * T-405, D4 "Позвать на помощь" (owner answer Q-128): no endpoint of its own. One press is the existing manual escalation
 * (`POST /incidents/{id}/escalate {expect_level}`, action `incidents.escalate`) followed by a note in the timeline
 * (`POST /incidents/{id}/notes {text}`, action `incidents.note`) that says who asked. The escalate body has no note field, so the note
 * is the second call. The API records the author of a note only as `actor_id` (an id; the text is stored as sent), so the requester's
 * name is written into the note text.
 *
 * Order: the escalation first, the note only after it, and only when the escalation paged the next level ([effectOf]): a refused
 * escalation, one that did not move the level (nothing left to page, a muted service) or one that finds the incident already further
 * (the timer or a colleague escalated meanwhile) writes no note. This holds online and through the offline queue: a queued note
 * depends on its escalation ([dev.dozor.incidents.queue.QueuedAction.after]) and is dropped and reported when the queue gives the
 * escalation up or it paged nobody.
 */
object HelpRules {
    /** `Name` of the contracts: a display name is at most 120 characters. */
    const val MAX_NAME = 120

    /**
     * Who may call for help: the roles that may escalate and add a note (`incidents.escalate`, `incidents.note`: engineer and up,
     * reach "environments"): every environment, or a scope that holds the incident's environment. An unknown role or scope, or an
     * incident without a known environment under a limited scope, allows nothing (the row is shown disabled). The server decides again.
     */
    fun permitted(role: CompanyRole, scope: EnvScope, incident: Incident): Boolean {
        if (role != CompanyRole.OWNER && role != CompanyRole.ADMIN && role != CompanyRole.ENGINEER) return false
        return when (scope) {
            EnvScope.All -> true
            is EnvScope.Only -> incident.envId?.lowercase()?.let { it in scope.envIds } ?: false
            EnvScope.Unknown -> false
        }
    }

    /** Offered for an open incident only: a resolved one cannot be escalated (409). Offline it is offered: both calls queue. */
    fun offered(incident: Incident): Boolean = incident.isOpen

    /**
     * The name written into the note: the display name, else the email (as the member list names people), cleaned so the server's
     * text rule accepts it and it stays one line (control, invisible characters and lone surrogates dropped, any whitespace made one
     * space) and
     * cut to [MAX_NAME] characters without splitting a surrogate pair. Null when nothing is left: the note then names nobody.
     */
    fun requester(name: String?, email: String?): String? = clean(name) ?: clean(email)

    /**
     * The person as the app knows them: the profile the server last answered (`GET /me`, fresher: a renamed person) when it is the
     * signed-in user's, else the user of the session. Then [requester].
     */
    fun requesterOf(sessionUserId: String, sessionName: String?, sessionEmail: String?, profileId: String?, profileName: String?, profileEmail: String?): String? =
        if (profileId != null && profileId == sessionUserId) requester(profileName, profileEmail) else requester(sessionName, sessionEmail)

    /**
     * A call for help of [incidentId] still waits in the offline queue (its escalation, or its note behind a sent escalation): a
     * second press would queue a second pair and page one more level, so it is not offered until the first one is through.
     */
    fun pending(queued: List<dev.dozor.incidents.queue.QueuedAction>, incidentId: String): Boolean =
        queued.any { it.incidentId == incidentId && it.after != null }

    private fun clean(raw: String?): String? {
        if (raw == null) return null
        val out = StringBuilder()
        var i = 0
        while (i < raw.length) {
            val cp = raw.codePointAt(i)
            i += Character.charCount(cp)
            when {
                Character.isWhitespace(cp) || Character.isSpaceChar(cp) -> {
                    if (out.isNotEmpty() && out.last() != ' ') out.append(' ')
                }
                StatusPageRules.isForbidden(cp) || Character.getType(cp) == Character.SURROGATE.toInt() -> Unit
                else -> out.appendCodePoint(cp)
            }
        }
        val text = out.toString().trim()
        if (text.isEmpty()) return null
        if (text.length <= MAX_NAME) return text
        val end = if (Character.isHighSurrogate(text[MAX_NAME - 1])) MAX_NAME - 1 else MAX_NAME
        return text.substring(0, end).trim().ifEmpty { null }
    }

    /**
     * The level of the escalate answer (an Incident). Null when the answer cannot be read: a 2xx counts as done, so the note is written
     * (the press was accepted; the timeline then shows what happened).
     */
    fun levelOf(answer: JsonElement?): Int? {
        val value = (answer as? JsonObject)?.get("escalation_level") as? JsonPrimitive ?: return null
        if (value.isString) return null
        return value.intOrNull?.takeIf { it >= 0 }
    }

    /**
     * What the escalation did, from the level it answered. A manual escalation takes exactly the next step (core: the step index is
     * `escalation_level + 1`), so:
     *  - exactly one above the level the screen showed: this press paged the next level;
     *  - the same level (or lower): the server's "no change" (nothing left to page, muted): nobody was paged;
     *  - more than one above: the incident was already further (`already_applied`: the timer or a colleague escalated meanwhile) and
     *    this press paged nobody.
     * An unreadable answer ([levelOf] null): the 2xx is taken as paged. Limit: when someone else took exactly the next step a moment
     * earlier the answer looks like this press's own step, and the note is written.
     */
    fun effectOf(expectLevel: Int, answeredLevel: Int?): EscalationEffect {
        if (answeredLevel == null) return EscalationEffect.Paged
        val next = expectLevel.toLong() + 1 // never overflows at Int.MAX_VALUE
        return when {
            answeredLevel.toLong() == next -> EscalationEffect.Paged
            answeredLevel.toLong() > next -> EscalationEffect.AlreadyAt(answeredLevel)
            else -> EscalationEffect.NobodyPaged
        }
    }
}

sealed interface EscalationEffect {
    data object Paged : EscalationEffect

    data object NobodyPaged : EscalationEffect

    data class AlreadyAt(val level: Int) : EscalationEffect
}

/** What one press of "Позвать на помощь" came to. */
sealed interface HelpOutcome {
    /** The next level was paged; [note] says what became of the note. */
    data class Paged(val note: NoteFate) : HelpOutcome

    /** The server answered the escalation without moving the level: nobody was paged and no note was written. */
    data object NobodyPaged : HelpOutcome

    /** The incident was already at [level] (escalated meanwhile): this press paged nobody and no note was written. */
    data class AlreadyAtLevel(val level: Int) : HelpOutcome

    /** A call for help of this incident still waits in the queue ([HelpRules.pending]): nothing new was queued or sent. */
    data object AlreadyWaiting : HelpOutcome

    /** No connection (or an earlier action of the incident still waits): the escalation is queued, the note behind it when [noteSaved]. */
    data class Queued(val noteSaved: Boolean) : HelpOutcome

    /** The server (or the app before sending) refused the escalation: nobody was paged, no note was written. */
    data class Rejected(val code: ApiErrorCode) : HelpOutcome

    /** The escalation could not be saved for later (queue full, storage failed): nothing will be sent. */
    data object NotSaved : HelpOutcome

    data object SessionEnded : HelpOutcome
}

/** The note after a sent escalation. */
sealed interface NoteFate {
    data object Sent : NoteFate

    /** It goes out by itself, after the escalation, with its own Idempotency-Key. */
    data object Queued : NoteFate

    /** Refused, not saved, or the session ended: the page went out without the note. */
    data class Failed(val code: ApiErrorCode?) : NoteFate
}

/** The note of an outcome of [IncidentsRepository.perform] that followed a sent escalation. */
fun noteFateOf(outcome: ActionOutcome): NoteFate = when (outcome) {
    ActionOutcome.Sent -> NoteFate.Sent
    ActionOutcome.Queued -> NoteFate.Queued
    is ActionOutcome.Rejected -> NoteFate.Failed(outcome.code)
    ActionOutcome.NotSaved -> NoteFate.Failed(null)
    ActionOutcome.SessionEnded -> NoteFate.Failed(ApiErrorCode.UNAUTHENTICATED)
}
