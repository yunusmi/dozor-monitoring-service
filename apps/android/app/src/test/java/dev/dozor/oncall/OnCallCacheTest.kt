package dev.dozor.oncall

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The duty overview as it is kept offline. */
class OnCallCacheTest {
    private val sre = Schedule("sch-1", "SRE", "platform", "Europe/Moscow", 1, "10:00", listOf("u-1", "u-2"))
    private val db = Schedule("sch-2", "DB", null, "UTC", 5, "09:00", listOf("u-3"))

    private val shifts = listOf(
        Shift(LayerKind.PRIMARY, "u-1", null, 1_000, 2_000, SegmentSource.LAYER),
        Shift(LayerKind.SECONDARY, null, NobodyReason.ALL_ON_VACATION, 1_000, 2_000, SegmentSource.LAYER),
        Shift(LayerKind.PRIMARY, "u-9", null, 2_000, 3_000, SegmentSource.OVERRIDE),
    )

    @Test
    fun theShownScheduleComesBackWithItsShiftsAndNames() {
        val names = mapOf("u-1" to "Аня", "u-2" to "Борис", "u-9" to "Вера")
        val back = OnCallCache.restore(OnCallCache.snapshotOf(listOf(sre, db), "sch-1", shifts, names))!!
        assertEquals(listOf(sre, db), back.schedules)
        assertEquals("sch-1", back.scheduleId)
        assertEquals(shifts, back.shifts)
        assertEquals(names, back.names)
    }

    @Test
    fun onlyNamesOfPeopleOfTheShownScheduleAreKept() {
        val names = mapOf("u-1" to "Аня", "u-3" to "Глеб (другое расписание)", "u-7" to "Никто")
        assertEquals(mapOf("u-1" to "Аня"), OnCallCache.snapshotOf(listOf(sre, db), "sch-1", shifts, names).names)
    }

    @Test
    fun aSnapshotWithoutItsShownScheduleIsNotShown() {
        assertNull(OnCallCache.restore(OnCallCache.snapshotOf(listOf(db), "sch-1", shifts, emptyMap())))
        assertNull(OnCallCache.restore(OnCallSnapshot()))
    }

    @Test
    fun shiftsThatEndBeforeTheyStartAreDroppedAndOrderIsRestored() {
        val snapshot = OnCallSnapshot(
            schedules = listOf(CachedSchedule("sch-1", members = listOf("u-1"))),
            scheduleId = "sch-1",
            shifts = listOf(
                CachedShift("primary", "u-1", null, start = 5_000, end = 6_000),
                CachedShift("primary", "u-1", null, start = 3_000, end = 3_000),
                CachedShift("weird", null, "volcano", start = 1_000, end = 2_000),
            ),
        )
        val back = OnCallCache.restore(snapshot)!!
        assertEquals(listOf(1_000L, 5_000L), back.shifts.map { it.startMillis })
        assertEquals(LayerKind.SECONDARY, back.shifts.first().layer) // an unknown layer never replaces the primary person
        assertEquals(NobodyReason.UNKNOWN, back.shifts.first().nobody)
    }

    @Test
    fun theShiftsAreCutAtTheBound() {
        val many = (0 until OnCallCache.MAX_SHIFTS + 1).map { Shift(LayerKind.PRIMARY, "u-1", null, it * 10L, it * 10L + 5, SegmentSource.LAYER) }
        assertEquals(OnCallCache.MAX_SHIFTS, OnCallCache.snapshotOf(listOf(sre), "sch-1", many, emptyMap()).shifts.size)
    }
}
