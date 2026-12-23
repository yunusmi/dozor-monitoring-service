package dev.dozor.services

import org.junit.Assert.assertEquals
import org.junit.Test

/** T-445: a service row overhangs the list by the same amount whether selected or not, and tells its parent the parent's width. */
class RowBleedTest {
    @Test
    fun theRowIsMeasuredWiderByTheOverhangOnBothSides() {
        assertEquals(1000 + 2 * 21, RowBleed.widened(1000, 21))
        assertEquals(42, RowBleed.widened(0, 21))
        assertEquals(1000, RowBleed.widened(1000, 0))
    }

    @Test
    fun theParentSeesItsOwnWidthBack() {
        // fillMaxWidth inside the widened bounds measures 1042: the parent of 1000 gets 1000 back.
        assertEquals(1000, RowBleed.reported(1042, 1000, 1000, 21))
        assertEquals(1000, RowBleed.reported(1042, 0, 1000, 21))
    }

    @Test
    fun theReportedWidthStaysWithinTheParentsBounds() {
        assertEquals(10, RowBleed.reported(20, 10, 1000, 21)) // narrower than both overhangs: the parent's minimum
        assertEquals(1000, RowBleed.reported(5000, 0, 1000, 21))
        assertEquals(4958, RowBleed.reported(5000, 0, null, 21)) // unbounded
    }
}
