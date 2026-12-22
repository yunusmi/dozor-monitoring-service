package dev.dozor.incidents

import dev.dozor.core.offline.CacheLimits
import dev.dozor.core.offline.CacheSlot
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** One row of the D3 list as it is kept offline: exactly the fields of [Incident], times as epoch millis. */
@Serializable
data class CachedIncident(
    val id: String,
    val number: Int = 0,
    val severity: String = "",
    val status: String = "",
    val title: String = "",
    @SerialName("started_at") val startedAt: Long? = null,
    @SerialName("acked_at") val ackedAt: Long? = null,
    @SerialName("acked_by") val ackedBy: String? = null,
    @SerialName("resolved_at") val resolvedAt: Long? = null,
    val escalated: Boolean = false,
    @SerialName("escalate_at") val escalateAt: Long? = null,
    @SerialName("escalation_level") val escalationLevel: Int = 0,
    val manual: Boolean = false,
    @SerialName("has_postmortem") val hasPostmortem: Boolean = false,
)

/** The first page of one chip of D3 and the names of the people who took its incidents ("ведёт Аня К."). */
@Serializable
data class IncidentsSnapshot(
    val items: List<CachedIncident> = emptyList(),
    val names: Map<String, String> = emptyMap(),
)

/** What a restored snapshot gives the list. */
data class RestoredIncidents(val items: List<Incident>, val names: Map<String, String>)

object IncidentsCache {
    /** The "Open" chip reads up to 2 x 100; the other chips 50 per page. Only the first page is kept. */
    const val MAX_ITEMS = 200

    fun slotOf(filter: IncidentFilter): CacheSlot = when (filter) {
        IncidentFilter.OPEN -> CacheSlot.INCIDENTS_OPEN
        IncidentFilter.MINE -> CacheSlot.INCIDENTS_MINE
        IncidentFilter.ALL -> CacheSlot.INCIDENTS_ALL
    }

    fun snapshotOf(items: List<Incident>, names: Map<String, String>): IncidentsSnapshot {
        val kept = items.asSequence().filter { CacheLimits.isSafeId(it.id) }.distinctBy { it.id }.take(MAX_ITEMS).toList()
        return IncidentsSnapshot(
            items = kept.map { it.toCached() },
            names = CacheLimits.namesFor(names, kept.mapNotNull { it.ackedBy }.toSet()),
        )
    }

    /** Rows without a plain id or repeated are dropped, the rest is cut at [MAX_ITEMS]; unknown enum values read as in the API mapping. */
    fun restore(snapshot: IncidentsSnapshot): RestoredIncidents {
        val items = snapshot.items.asSequence()
            .filter { CacheLimits.isSafeId(it.id) }
            .distinctBy { it.id }
            .take(MAX_ITEMS)
            .map { it.toDomain() }
            .toList()
        return RestoredIncidents(items, CacheLimits.namesFor(snapshot.names, items.mapNotNull { it.ackedBy }.toSet()))
    }

    private fun Incident.toCached() = CachedIncident(
        id = id,
        number = number,
        severity = severity.wire,
        status = status.wire,
        title = title,
        startedAt = startedAtMillis,
        ackedAt = ackedAtMillis,
        ackedBy = ackedBy,
        resolvedAt = resolvedAtMillis,
        escalated = escalated,
        escalateAt = escalateAtMillis,
        escalationLevel = escalationLevel,
        manual = manual,
        hasPostmortem = hasPostmortem,
    )

    private fun CachedIncident.toDomain() = Incident(
        id = id,
        number = number,
        severity = Severity.fromWire(severity),
        status = IncidentStatus.fromWire(status),
        title = title,
        startedAtMillis = startedAt,
        ackedAtMillis = ackedAt,
        ackedBy = ackedBy,
        resolvedAtMillis = resolvedAt,
        escalated = escalated,
        escalateAtMillis = escalateAt,
        escalationLevel = escalationLevel.coerceAtLeast(0),
        manual = manual,
        hasPostmortem = hasPostmortem,
    )
}
