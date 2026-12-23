package dev.dozor.incidents

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** What the screens use: wire strings turned into enums and epoch millis. */
data class Incident(
    val id: String,
    val number: Int,
    val severity: Severity,
    val status: IncidentStatus,
    val title: String,
    val startedAtMillis: Long?,
    val ackedAtMillis: Long?,
    /** User id of whoever took the incident (the contract has no name here). */
    val ackedBy: String?,
    val resolvedAtMillis: Long?,
    val escalated: Boolean,
    val escalateAtMillis: Long?,
    /** Policy level reached; the escalate call sends it as `expect_level`. */
    val escalationLevel: Int = 0,
    /** Opened by hand, not by a failing check. */
    val manual: Boolean = false,
    val hasPostmortem: Boolean = false,
    /** T-398: the environment of the incident and the check that opened it (the sparkline reads its results); null when unknown. */
    val envId: String? = null,
    val rootCheckId: String? = null,
) {
    val isOpen: Boolean get() = status != IncidentStatus.RESOLVED
}

enum class TimelineKind { OPENED, NOTIFIED, ACKED, ESCALATED, NOTE, STATUS_PAGE, RESOLVED, GROUPED, OTHER }

data class TimelineEntry(val id: String, val atMillis: Long?, val kind: TimelineKind, val actorId: String?, val noteText: String?)

data class IncidentDetail(val incident: Incident, val timeline: List<TimelineEntry>, val alertCount: Int)

data class IncidentPage(val items: List<Incident>, val nextCursor: String?)

fun ApiIncident.toDomain() = Incident(
    id = id,
    number = number,
    severity = Severity.fromWire(severity),
    status = IncidentStatus.fromWire(status),
    title = title,
    startedAtMillis = Iso.parseMillis(startedAt),
    ackedAtMillis = Iso.parseMillis(ackedAt),
    ackedBy = ackedBy,
    resolvedAtMillis = Iso.parseMillis(resolvedAt),
    escalated = escalated,
    escalateAtMillis = Iso.parseMillis(escalateAt),
    escalationLevel = escalationLevel,
    manual = manual,
    hasPostmortem = hasPostmortem,
    envId = envId,
    rootCheckId = rootCheckId,
)

fun ApiIncidentEvent.toEntry() = TimelineEntry(
    id = id,
    atMillis = Iso.parseMillis(at),
    kind = timelineKindOf(type),
    actorId = actorId,
    // ASSUMPTION: a note event keeps its text in data.text (the contract calls data an opaque JsonPayload).
    noteText = ((data as? JsonObject)?.get("text") as? JsonPrimitive)?.contentOrNull?.take(MAX_NOTE_SHOWN),
)

fun timelineKindOf(type: String): TimelineKind = when (type) {
    "opened" -> TimelineKind.OPENED
    "notified" -> TimelineKind.NOTIFIED
    "acked" -> TimelineKind.ACKED
    "escalated" -> TimelineKind.ESCALATED
    "note" -> TimelineKind.NOTE
    "status_page" -> TimelineKind.STATUS_PAGE
    "resolved" -> TimelineKind.RESOLVED
    "grouped" -> TimelineKind.GROUPED
    else -> TimelineKind.OTHER
}

fun ApiIncidentDetail.toDomain() = IncidentDetail(
    incident = toIncident().toDomain(),
    timeline = events.map { it.toEntry() },
    alertCount = alerts.sumOf { it.count },
)

private const val MAX_NOTE_SHOWN = 4000

/** The user's actions on an incident. */
enum class IncidentAction { ACK, ESCALATE, SNOOZE, NOTE, RESOLVE }

object IncidentRules {
    /**
     * Which actions the sheet offers (Q-40, decisions log):
     *  - a triggered incident can be taken, escalated, snoozed, noted and resolved;
     *  - an ACKNOWLEDGED incident can still be escalated by hand, at any time (and snoozed, noted, resolved), but not taken again;
     *  - a resolved incident only takes notes.
     * Snooze mutes only the NON-critical notifications of this person; the sheet says so.
     */
    fun available(incident: Incident): List<IncidentAction> = when (incident.status) {
        IncidentStatus.TRIGGERED -> listOf(
            IncidentAction.ACK, IncidentAction.ESCALATE, IncidentAction.SNOOZE, IncidentAction.NOTE, IncidentAction.RESOLVE,
        )
        IncidentStatus.ACKNOWLEDGED -> listOf(
            IncidentAction.ESCALATE, IncidentAction.SNOOZE, IncidentAction.NOTE, IncidentAction.RESOLVE,
        )
        IncidentStatus.RESOLVED -> listOf(IncidentAction.NOTE)
    }

    /** Snooze choices in minutes; the contract allows 1..1440. */
    val snoozeChoices: List<Int> = listOf(15, 30, 60, 240, 1440)
}

/** The list filters of the D3 chips. */
enum class IncidentFilter { OPEN, MINE, ALL }

/** Who is named on an incident row (D3: "ведёт Аня К."). */
object IncidentPeople {
    /**
     * The name of the person who took an open incident, when it is someone else and the company directory knows them; null otherwise
     * (the row then says "taken", "you are on it" or "not taken" as before). A resolved incident names nobody.
     */
    fun takenBy(incident: Incident, me: String, names: Map<String, String>): String? {
        if (incident.status != IncidentStatus.ACKNOWLEDGED) return null
        val who = incident.ackedBy ?: return null
        if (who == me) return null
        return names[who]?.trim()?.takeIf { it.isNotEmpty() }
    }
}
