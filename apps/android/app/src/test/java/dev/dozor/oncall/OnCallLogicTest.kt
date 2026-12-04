package dev.dozor.oncall

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OnCallLogicTest {
    private val h = 3_600_000L
    private val now = 100 * h

    private fun shift(
        user: String?,
        from: Long,
        to: Long,
        layer: LayerKind = LayerKind.PRIMARY,
        nobody: NobodyReason? = null,
        source: SegmentSource = SegmentSource.LAYER,
    ) = Shift(layer, user, nobody, from, to, source)

    @Test
    fun touchingShiftsOfOnePersonReadAsOne() {
        val merged = OnCallLogic.merge(listOf(shift("a", 0, 10 * h), shift("a", 10 * h, 20 * h), shift("b", 20 * h, 30 * h)))
        assertEquals(listOf(0L to 20 * h, 20 * h to 30 * h), merged.map { it.startMillis to it.endMillis })
    }

    @Test
    fun anOverrideIsNotMergedIntoTheRotationAroundIt() {
        val merged = OnCallLogic.merge(listOf(shift("a", 0, 10 * h), shift("a", 10 * h, 12 * h, source = SegmentSource.OVERRIDE)))
        assertEquals(2, merged.size)
    }

    @Test
    fun layersAreMergedSeparately() {
        val merged = OnCallLogic.merge(listOf(shift("a", 0, 10 * h), shift("a", 10 * h, 20 * h, layer = LayerKind.SECONDARY)))
        assertEquals(2, merged.size)
    }

    @Test
    fun currentFindsTheShiftThatContainsNowAndTheEndIsExclusive() {
        val s = listOf(shift("a", 0, now), shift("b", now, now + h))
        assertEquals("b", OnCallLogic.current(s, LayerKind.PRIMARY, now)?.userId)
        assertNull(OnCallLogic.current(s, LayerKind.PRIMARY, now + h))
    }

    @Test
    fun theSamePersonInBothLayersIsShownOnceQ40() {
        val s = listOf(shift("a", 0, 2 * now), shift("a", 0, 2 * now, layer = LayerKind.SECONDARY))
        assertNull(OnCallLogic.currentSecondary(s, now))
        val other = listOf(shift("a", 0, 2 * now), shift("b", 0, 2 * now, layer = LayerKind.SECONDARY))
        assertEquals("b", OnCallLogic.currentSecondary(other, now)?.userId)
    }

    @Test
    fun nobodyOnCallIsAShiftWithAReasonNotAMissingOne() {
        val s = listOf(shift(null, 0, 2 * now, nobody = NobodyReason.ALL_ON_VACATION))
        val cur = OnCallLogic.current(s, LayerKind.PRIMARY, now)
        assertNull(cur?.userId)
        assertEquals(NobodyReason.ALL_ON_VACATION, cur?.nobody)
        assertFalse(OnCallLogic.onCallNow(s, "a", now))
    }

    @Test
    fun myCurrentOrNextShift() {
        val s = listOf(shift("a", 0, 50 * h), shift("b", 50 * h, 120 * h), shift("a", 120 * h, 130 * h), shift("a", 200 * h, 210 * h))
        assertEquals(120 * h, OnCallLogic.mineCurrentOrNext(s, "a", now)?.startMillis)
        assertTrue(OnCallLogic.onCallNow(s, "b", now))
        assertEquals(50 * h, OnCallLogic.mineCurrentOrNext(s, "b", now)?.startMillis) // running now
        assertNull(OnCallLogic.mineCurrentOrNext(s, "c", now))
        assertEquals(listOf(120 * h, 200 * h), OnCallLogic.mineUpcoming(s, "a", now, 5).map { it.startMillis })
        assertEquals(1, OnCallLogic.mineUpcoming(s, "a", now, 1).size)
    }

    @Test
    fun upcomingStartsAfterNowAndIsLimited() {
        val s = listOf(shift("a", 0, 90 * h), shift("b", 90 * h, 110 * h), shift("c", 110 * h, 120 * h), shift("d", 120 * h, 130 * h))
        assertEquals(listOf("c", "d"), OnCallLogic.upcoming(s, LayerKind.PRIMARY, now, 2).map { it.userId })
        assertEquals(listOf("c"), OnCallLogic.upcoming(s, LayerKind.PRIMARY, now, 1).map { it.userId })
    }

    @Test
    fun swapCandidatesExcludeMeAndRepeats() {
        assertEquals(listOf("b", "c"), OnCallLogic.swapCandidates(listOf("a", "b", "a", "c", "b"), "a"))
        assertTrue(OnCallLogic.swapCandidates(listOf("a"), "a").isEmpty())
        assertFalse(OnCallLogic.canSwap(shift("a", 0, now), now))
        assertTrue(OnCallLogic.canSwap(shift("a", 0, now + 1), now))
    }
}
