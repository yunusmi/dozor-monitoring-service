package dev.dozor.incidents

import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CountdownTest {
    @Test
    fun secondsAreRoundedUpAndNeverNegative() {
        assertEquals(252L, Countdown.secondsLeft(252_000, 0))
        assertEquals(2L, Countdown.secondsLeft(1_001, 0)) // 1.001 s left rounds up to 2: never 0:00 early
        assertEquals(1L, Countdown.secondsLeft(1, 0))
        assertEquals(0L, Countdown.secondsLeft(1_000, 1_000))
        assertEquals(0L, Countdown.secondsLeft(1_000, 5_000)) // already past
    }

    @Test
    fun noTimerWithoutEscalateAt() {
        assertNull(Countdown.secondsLeft(null, 123))
    }

    @Test
    fun formatIsMinutesAndSecondsThenHours() {
        assertEquals("4:12", Countdown.format(252))
        assertEquals("0:05", Countdown.format(5))
        assertEquals("0:00", Countdown.format(0))
        assertEquals("0:00", Countdown.format(-3))
        assertEquals("59:59", Countdown.format(3599))
        assertEquals("1:02:05", Countdown.format(3725))
    }

    @Test
    fun theFlowFollowsTheInjectedClockAndEndsAtZero() = runBlocking {
        var now = 0L
        val values = Countdown.flowOf(escalateAtMillis = 3_000, clock = { now }, tick = { now += 1_000 }).toList()
        assertEquals(listOf<Long?>(3, 2, 1, 0), values)
    }

    @Test
    fun theFlowSkipsAheadWhenTheClockJumps() = runBlocking {
        var now = 0L
        val values = Countdown.flowOf(10_000, { now }, { now += 4_000 }).toList()
        assertEquals(listOf<Long?>(10, 6, 2, 0), values)
    }

    @Test
    fun theFlowOfNoTimerEmitsNullOnce() = runBlocking {
        val values = Countdown.flowOf(null, { 0L }, { error("must not tick") }).toList()
        assertEquals(listOf<Long?>(null), values)
    }

    @Test
    fun anAlreadyDueTimerEmitsZeroAndStops() = runBlocking {
        val values = Countdown.flowOf(500, { 9_999L }, { error("must not tick") }).toList()
        assertEquals(listOf<Long?>(0), values)
    }

    private fun incident(status: IncidentStatus, escalateAt: Long?) =
        Incident("i", 1, Severity.CRITICAL, status, "t", null, null, null, null, false, escalateAt)

    @Test
    fun onlyATriggeredIncidentWithATimerCountsDown() {
        assertTrue(Countdown.applies(incident(IncidentStatus.TRIGGERED, 1)))
        assertFalse(Countdown.applies(incident(IncidentStatus.TRIGGERED, null)))
        assertFalse(Countdown.applies(incident(IncidentStatus.ACKNOWLEDGED, 1))) // taken: the timer no longer escalates it
        assertFalse(Countdown.applies(incident(IncidentStatus.RESOLVED, 1)))
    }

    @Test
    fun agesPickTheRightUnit() {
        val now = 100L * 24 * 3600 * 1000
        fun age(msAgo: Long) = Ages.of(now - msAgo, now)
        assertEquals(Age(AgeUnit.NOW, 0), age(30_000))
        assertEquals(Age(AgeUnit.MINUTES, 14), age(14 * 60_000))
        assertEquals(Age(AgeUnit.MINUTES, 59), age(59 * 60_000 + 59_000))
        assertEquals(Age(AgeUnit.HOURS, 9), age(9 * 3_600_000))
        assertEquals(Age(AgeUnit.DAYS, 2), age(49 * 3_600_000))
        assertEquals(Age(AgeUnit.NOW, 0), Ages.of(now + 5_000, now)) // a clock a little behind the server: not negative
        assertNull(Ages.of(null, now))
    }
}
