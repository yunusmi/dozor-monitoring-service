package dev.dozor.oncall

import dev.dozor.core.offline.CacheLimits
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class CachedSchedule(
    val id: String,
    val name: String = "",
    val team: String? = null,
    val zone: String = "UTC",
    @SerialName("handoff_dow") val handoffDow: Int = 1,
    @SerialName("handoff_time") val handoffTime: String = "00:00",
    val members: List<String> = emptyList(),
)

@Serializable
data class CachedShift(
    val layer: String = "",
    @SerialName("user_id") val userId: String? = null,
    val nobody: String? = null,
    val start: Long,
    val end: Long,
    val override: Boolean = false,
)

/** The schedules, the one shown, its shifts (the window the screen read) and the names of the people in it. */
@Serializable
data class OnCallSnapshot(
    val schedules: List<CachedSchedule> = emptyList(),
    @SerialName("schedule_id") val scheduleId: String? = null,
    val shifts: List<CachedShift> = emptyList(),
    val names: Map<String, String> = emptyMap(),
)

data class RestoredOnCall(val schedules: List<Schedule>, val scheduleId: String, val shifts: List<Shift>, val names: Map<String, String>)

object OnCallCache {
    const val MAX_SCHEDULES = 200

    /** Four weeks of two layers with overrides stay far below this. */
    const val MAX_SHIFTS = 2000

    /** People of one schedule kept (members of the layers). */
    const val MAX_MEMBERS = 1000

    fun snapshotOf(schedules: List<Schedule>, scheduleId: String?, shifts: List<Shift>, names: Map<String, String>): OnCallSnapshot {
        val kept = schedules.asSequence().filter { CacheLimits.isSafeId(it.id) }.distinctBy { it.id }.take(MAX_SCHEDULES).toList()
        val shown = kept.firstOrNull { it.id == scheduleId }
        val keptShifts = if (shown == null) emptyList() else shifts.filter { it.endMillis > it.startMillis }.take(MAX_SHIFTS)
        // Names only of the people the screen of the shown schedule can name: those on its shifts and in its layers (the swap sheet).
        val people = keptShifts.mapNotNull { it.userId }.toSet() + shown?.memberIds.orEmpty().take(MAX_MEMBERS)
        return OnCallSnapshot(
            schedules = kept.map {
                CachedSchedule(it.id, it.name, it.team, it.zoneId, it.handoffDow, it.handoffTime, it.memberIds.take(MAX_MEMBERS))
            },
            scheduleId = shown?.id,
            shifts = keptShifts.map {
                CachedShift(it.layer.wire, it.userId, it.nobody?.wire, it.startMillis, it.endMillis, it.source == SegmentSource.OVERRIDE)
            },
            names = CacheLimits.namesFor(names, people),
        )
    }

    /** Null when the snapshot does not name one of its own schedules (its shifts would be shown under the wrong one). */
    fun restore(snapshot: OnCallSnapshot): RestoredOnCall? {
        val schedules = snapshot.schedules.asSequence().filter { CacheLimits.isSafeId(it.id) }.distinctBy { it.id }.take(MAX_SCHEDULES)
            .map {
                Schedule(
                    id = it.id,
                    name = it.name.ifBlank { it.id },
                    team = it.team?.takeIf { t -> t.isNotBlank() },
                    zoneId = it.zone,
                    handoffDow = it.handoffDow,
                    handoffTime = it.handoffTime,
                    memberIds = it.members.asSequence().filter { m -> m.isNotBlank() }.distinct().take(MAX_MEMBERS).toList(),
                )
            }.toList()
        val shown = schedules.firstOrNull { it.id == snapshot.scheduleId } ?: return null
        val shifts = snapshot.shifts.asSequence().filter { it.end > it.start }.take(MAX_SHIFTS).map {
            val user = it.userId?.takeIf { u -> u.isNotBlank() }
            Shift(
                layer = LayerKind.fromWire(it.layer),
                userId = user,
                nobody = if (user == null) NobodyReason.fromWire(it.nobody) ?: NobodyReason.UNKNOWN else null,
                startMillis = it.start,
                endMillis = it.end,
                source = if (it.override) SegmentSource.OVERRIDE else SegmentSource.LAYER,
            )
        }.sortedWith(compareBy<Shift> { it.startMillis }.thenBy { it.layer.ordinal }).toList()
        val people = shifts.mapNotNull { it.userId }.toSet() + shown.memberIds
        return RestoredOnCall(schedules, shown.id, shifts, CacheLimits.namesFor(snapshot.names, people))
    }
}
