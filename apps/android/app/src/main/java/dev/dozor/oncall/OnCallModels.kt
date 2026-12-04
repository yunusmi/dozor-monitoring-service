package dev.dozor.oncall

import dev.dozor.incidents.Iso
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Typed mirrors of packages/contracts/src/oncall. The read side is tolerant: enums arrive as strings, every field but the
 * ids has a default, unknown keys are ignored. A segment whose times cannot be read is dropped, not fatal.
 */
@Serializable
data class ApiLayer(
    val id: String = "",
    val kind: String = "primary",
    @SerialName("rotation_days") val rotationDays: Int = 7,
    val members: List<String> = emptyList(),
    @SerialName("offset_days") val offsetDays: Int = 0,
)

@Serializable
data class ApiSchedule(
    val id: String,
    val name: String = "",
    val team: String? = null,
    val timezone: String = "UTC",
    /** Q-32: the local date the rotation counts from. */
    @SerialName("anchor_date") val anchorDate: String = "",
    /** Q-32: ISO weekday of the handover, 1 = Monday ... 7 = Sunday. */
    @SerialName("handoff_dow") val handoffDow: Int = 1,
    @SerialName("handoff_time") val handoffTime: String = "00:00",
    val layers: List<ApiLayer> = emptyList(),
)

@Serializable
data class ApiSegment(
    @SerialName("user_id") val userId: String? = null,
    val nobody: String? = null,
    @SerialName("starts_at") val startsAt: String? = null,
    @SerialName("ends_at") val endsAt: String? = null,
    val source: String = "layer",
)

@Serializable
data class ApiLayerTimeline(
    @SerialName("layer_id") val layerId: String = "",
    val kind: String = "primary",
    val segments: List<ApiSegment> = emptyList(),
)

@Serializable
data class ApiTimeline(val layers: List<ApiLayerTimeline> = emptyList())

/** `POST /schedules/{id}/swap-requests`. Exactly the contract fields. */
@Serializable
data class SwapBody(
    @SerialName("to_user_id") val toUserId: String,
    @SerialName("starts_at") val startsAt: String,
    @SerialName("ends_at") val endsAt: String,
)

enum class LayerKind(val wire: String) {
    PRIMARY("primary"),
    SECONDARY("secondary");

    companion object {
        /** An unknown layer counts as the secondary one: it never replaces the primary person on the screen. */
        fun fromWire(value: String?): LayerKind = entries.firstOrNull { it.wire == value } ?: SECONDARY
    }
}

/** Why nobody is on call in a segment (contract `NobodyReason`). */
enum class NobodyReason(val wire: String) {
    NO_LAYER("no_layer"),
    INVALID_LAYER("invalid_layer"),
    INVALID_SCHEDULE("invalid_schedule"),
    ALL_ON_VACATION("all_on_vacation"),
    UNKNOWN("");

    companion object {
        fun fromWire(value: String?): NobodyReason? =
            if (value == null) null else entries.firstOrNull { it.wire == value && it != UNKNOWN } ?: UNKNOWN
    }
}

enum class SegmentSource { OVERRIDE, LAYER }

data class Schedule(
    val id: String,
    val name: String,
    val team: String?,
    /** IANA name; the times of the schedule are shown in this zone. */
    val zoneId: String,
    val handoffDow: Int,
    val handoffTime: String,
    /** Everybody who is in any layer, in order, no repeats (the people a shift can be swapped with). */
    val memberIds: List<String>,
)

/** One stretch of one layer: [userId] is on call, or nobody ([userId] null, [nobody] says why). */
data class Shift(
    val layer: LayerKind,
    val userId: String?,
    val nobody: NobodyReason?,
    val startMillis: Long,
    val endMillis: Long,
    val source: SegmentSource,
) {
    fun contains(at: Long) = at in startMillis until endMillis
}

fun ApiSchedule.toDomain() = Schedule(
    id = id,
    name = name.ifBlank { id },
    team = team?.takeIf { it.isNotBlank() },
    zoneId = timezone,
    handoffDow = handoffDow,
    handoffTime = handoffTime,
    memberIds = layers.flatMap { it.members }.distinct(),
)

/** All the shifts of a timeline, oldest first. Segments without readable times, or that end before they start, are dropped. */
fun ApiTimeline.toShifts(): List<Shift> {
    val out = ArrayList<Shift>()
    for (layer in layers) {
        val kind = LayerKind.fromWire(layer.kind)
        for (s in layer.segments) {
            val start = Iso.parseMillis(s.startsAt) ?: continue
            val end = Iso.parseMillis(s.endsAt) ?: continue
            if (end <= start) continue
            val user = s.userId?.takeIf { it.isNotBlank() }
            out += Shift(
                layer = kind,
                userId = user,
                nobody = if (user == null) NobodyReason.fromWire(s.nobody) ?: NobodyReason.UNKNOWN else null,
                startMillis = start,
                endMillis = end,
                source = if (s.source == "override") SegmentSource.OVERRIDE else SegmentSource.LAYER,
            )
        }
    }
    return out.sortedWith(compareBy<Shift> { it.startMillis }.thenBy { it.layer.ordinal })
}
