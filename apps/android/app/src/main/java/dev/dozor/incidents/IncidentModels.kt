package dev.dozor.incidents

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import java.time.OffsetDateTime
import java.time.format.DateTimeParseException

/**
 * Typed mirrors of packages/contracts/src/incidents. The read side is tolerant: enums arrive as plain strings and are
 * mapped by [IncidentStatus.fromWire] / [Severity.fromWire], so a value a newer server adds never fails a parse.
 */
@Serializable
data class ApiIncident(
    val id: String,
    val number: Int,
    @SerialName("env_id") val envId: String? = null,
    val severity: String = "warning",
    val status: String = "triggered",
    val title: String = "",
    @SerialName("started_at") val startedAt: String? = null,
    @SerialName("acked_at") val ackedAt: String? = null,
    @SerialName("acked_by") val ackedBy: String? = null,
    @SerialName("resolved_at") val resolvedAt: String? = null,
    val escalated: Boolean = false,
    @SerialName("last_notified_at") val lastNotifiedAt: String? = null,
    @SerialName("escalate_at") val escalateAt: String? = null,
    /** Policy level reached (0 before the first escalation); sent back as `expect_level`. Defaults keep an older server readable. */
    @SerialName("escalation_level") val escalationLevel: Int = 0,
    /** Opened by hand, not by a failing check. */
    val manual: Boolean = false,
    @SerialName("has_postmortem") val hasPostmortem: Boolean = false,
    /** T-398: the check that opened the incident (its sparkline); null for a manual incident or an older server. */
    @SerialName("root_check_id") val rootCheckId: String? = null,
)

@Serializable
data class ApiIncidentEvent(
    val id: String,
    val at: String? = null,
    val type: String = "",
    @SerialName("actor_id") val actorId: String? = null,
    val data: JsonElement? = null,
)

@Serializable
data class ApiIncidentAlert(
    @SerialName("check_id") val checkId: String,
    @SerialName("first_at") val firstAt: String? = null,
    @SerialName("last_at") val lastAt: String? = null,
    val count: Int = 1,
)

/** `GET /incidents/{id}`: the incident fields plus events (oldest first) and grouped alerts. */
@Serializable
data class ApiIncidentDetail(
    val id: String,
    val number: Int,
    @SerialName("env_id") val envId: String? = null,
    val severity: String = "warning",
    val status: String = "triggered",
    val title: String = "",
    @SerialName("started_at") val startedAt: String? = null,
    @SerialName("acked_at") val ackedAt: String? = null,
    @SerialName("acked_by") val ackedBy: String? = null,
    @SerialName("resolved_at") val resolvedAt: String? = null,
    val escalated: Boolean = false,
    @SerialName("last_notified_at") val lastNotifiedAt: String? = null,
    @SerialName("escalate_at") val escalateAt: String? = null,
    @SerialName("escalation_level") val escalationLevel: Int = 0,
    val manual: Boolean = false,
    @SerialName("has_postmortem") val hasPostmortem: Boolean = false,
    @SerialName("root_check_id") val rootCheckId: String? = null,
    val events: List<ApiIncidentEvent> = emptyList(),
    @SerialName("events_next_cursor") val eventsNextCursor: String? = null,
    val alerts: List<ApiIncidentAlert> = emptyList(),
) {
    fun toIncident() = ApiIncident(
        id, number, envId, severity, status, title, startedAt, ackedAt, ackedBy, resolvedAt, escalated, lastNotifiedAt, escalateAt,
        escalationLevel, manual, hasPostmortem, rootCheckId,
    )
}

/** `{items, next_cursor}`: keyset page. */
@Serializable
data class ApiIncidentPage(
    val items: List<ApiIncident> = emptyList(),
    @SerialName("next_cursor") val nextCursor: String? = null,
)

// ---- write side (strict: exactly the contract fields) ----

@Serializable
data class AckBody(val source: String)

@Serializable
data class SnoozeBody(val minutes: Int)

/** Body of `POST /incidents/{id}/escalate`: the level the app saw. A stale level answers 200 with the current incident and pages nobody. */
@Serializable
data class EscalateBody(@SerialName("expect_level") val expectLevel: Int)

@Serializable
data class NoteBody(val text: String) {
    /** The note text is the user's own words: never printed. */
    override fun toString(): String = "NoteBody(***)"
}

enum class IncidentStatus(val wire: String) {
    TRIGGERED("triggered"),
    ACKNOWLEDGED("acknowledged"),
    RESOLVED("resolved");

    companion object {
        /** An unknown status counts as open and not yet taken: the safest thing to show (the incident stays visible). */
        fun fromWire(value: String?): IncidentStatus = entries.firstOrNull { it.wire == value } ?: TRIGGERED
    }
}

enum class Severity(val wire: String) {
    WARNING("warning"),
    CRITICAL("critical");

    companion object {
        /** An unknown severity counts as critical: never understate. */
        fun fromWire(value: String?): Severity = entries.firstOrNull { it.wire == value } ?: CRITICAL
    }
}

/** Contract `ActionSource`: which client performed the action. This app is always [ANDROID]. */
enum class ActionSource(val wire: String) {
    WEB("web"),
    IOS("ios"),
    ANDROID("android"),
    TELEGRAM("telegram"),
}

/** ISO-8601 timestamps of the contracts (`Z` or an offset) to epoch millis; null when absent or malformed. */
object Iso {
    fun parseMillis(value: String?): Long? {
        if (value.isNullOrBlank()) return null
        return try {
            OffsetDateTime.parse(value).toInstant().toEpochMilli()
        } catch (e: DateTimeParseException) {
            null
        }
    }
}
