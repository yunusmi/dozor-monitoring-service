package dev.dozor.oncall

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.delay
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime

/**
 * One weekly schedule for the `demo` flavor and the unit tests. The handover is Friday 10:00 in the schedule's zone (Q-32: the
 * ISO weekday 5), computed with java.time so a zone with daylight saving moves with it. The primary and the secondary layer
 * rotate over the same three people one step apart, so nobody is in both at once (Q-40).
 */
class FakeOnCallSource(
    private val clock: () -> Long,
    private val latencyMillis: Long = 0,
    private val zoneId: String = "Europe/Moscow",
    /** The demo user's id (the first fake account is `u-1`). */
    private val meId: String = "u-1",
) : OnCallSource {

    /** Test hook: while true every call fails like a lost connection. */
    @Volatile
    var offline = false

    /** Test hook: the next swap fails with this (once). */
    @Volatile
    var failNextSwapWith: ApiException? = null

    /** Every swap request that reached the "server". */
    val swaps = ArrayList<Triple<String, Long, Long>>()

    private val rotation = listOf("u-2", meId, "u-3")

    private val schedule = Schedule(
        id = "sch-main",
        name = "Backend",
        team = "Backend",
        zoneId = zoneId,
        handoffDow = 5,
        handoffTime = "10:00",
        memberIds = rotation,
    )

    override suspend fun schedules(): List<Schedule> {
        gate()
        return listOf(schedule)
    }

    override suspend fun timeline(scheduleId: String, fromMillis: Long, toMillis: Long): List<Shift> {
        gate()
        if (scheduleId != schedule.id) throw ApiException(ApiErrorCode.NOT_FOUND, 404)
        val zone = ZoneId.of(zoneId)
        // The last Friday 10:00 at or before the start of the range, then one shift per week (by local date, so DST is respected).
        var start = ZonedDateTime.ofInstant(Instant.ofEpochMilli(fromMillis), zone).withHour(10).withMinute(0).withSecond(0).withNano(0)
        while (start.dayOfWeek.value != 5 || start.toInstant().toEpochMilli() > fromMillis) start = start.minusDays(1)
        val out = ArrayList<Shift>()
        var week = 0
        // Absolute week number keeps the rotation stable whatever range is asked for.
        val epochWeek = Math.floorDiv(start.toLocalDate().toEpochDay(), 7L).toInt()
        while (start.toInstant().toEpochMilli() < toMillis) {
            val next = start.plusWeeks(1)
            val index = epochWeek + week
            out += Shift(LayerKind.PRIMARY, rotation[Math.floorMod(index, 3)], null, start.toInstant().toEpochMilli(), next.toInstant().toEpochMilli(), SegmentSource.LAYER)
            out += Shift(LayerKind.SECONDARY, rotation[Math.floorMod(index + 1, 3)], null, start.toInstant().toEpochMilli(), next.toInstant().toEpochMilli(), SegmentSource.LAYER)
            start = next
            week += 1
        }
        return out
    }

    override suspend fun requestSwap(scheduleId: String, toUserId: String, startMillis: Long, endMillis: Long) {
        gate()
        val failure = failNextSwapWith
        if (failure != null) {
            failNextSwapWith = null
            throw failure
        }
        if (scheduleId != schedule.id || toUserId !in rotation || toUserId == meId || endMillis <= startMillis) {
            throw ApiException(ApiErrorCode.VALIDATION_FAILED, 422)
        }
        swaps += Triple(toUserId, startMillis, endMillis)
    }

    override suspend fun names(): Map<String, String> {
        gate()
        return mapOf("u-1" to "Anna K.", "u-2" to "Boris L.", "u-3" to "Igor S.")
    }

    private suspend fun gate() {
        if (latencyMillis > 0) delay(latencyMillis)
        if (offline) throw ApiException(ApiErrorCode.NETWORK)
    }
}
