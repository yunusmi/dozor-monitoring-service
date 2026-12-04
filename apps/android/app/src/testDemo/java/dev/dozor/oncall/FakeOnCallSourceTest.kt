package dev.dozor.oncall

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime

class FakeOnCallSourceTest {
    private val zone = ZoneId.of("Europe/Moscow")
    private val now = ZonedDateTime.of(2026, 12, 2, 12, 0, 0, 0, zone).toInstant().toEpochMilli() // a Wednesday
    private val day = 24L * 3_600_000

    private fun source() = FakeOnCallSource(clock = { now })

    private fun shifts(s: FakeOnCallSource, days: Long = 28) = runBlocking { s.timeline("sch-main", now - 3_600_000, now + days * day) }

    @Test
    fun handoversAreFridayTenInTheScheduleZone() {
        val s = shifts(source())
        assertTrue(s.isNotEmpty())
        for (shift in s) {
            val t = Instant.ofEpochMilli(shift.startMillis).atZone(zone)
            assertEquals(5, t.dayOfWeek.value)
            assertEquals(10, t.hour)
            assertEquals(0, t.minute)
        }
    }

    @Test
    fun nobodyIsInBothLayersAtOnceQ40() {
        val s = shifts(source())
        for (p in s.filter { it.layer == LayerKind.PRIMARY }) {
            val twin = s.single { it.layer == LayerKind.SECONDARY && it.startMillis == p.startMillis }
            assertTrue(p.userId != twin.userId)
        }
    }

    @Test
    fun theTimelineHasNoGapsAndTheCurrentShiftCoversNow() {
        val s = shifts(source()).filter { it.layer == LayerKind.PRIMARY }
        for (i in 1 until s.size) assertEquals(s[i - 1].endMillis, s[i].startMillis)
        assertNotNull(OnCallLogic.current(s, LayerKind.PRIMARY, now))
    }

    @Test
    fun theRotationDoesNotDependOnTheRangeAsked() {
        val a = runBlocking { source().timeline("sch-main", now, now + 14 * day) }
        val b = runBlocking { source().timeline("sch-main", now - 10 * day, now + 30 * day) }
        val ca = OnCallLogic.current(a, LayerKind.PRIMARY, now)?.userId
        val cb = OnCallLogic.current(b, LayerKind.PRIMARY, now)?.userId
        assertEquals(ca, cb)
    }

    @Test
    fun aSwapNeedsAColleagueAndARange() {
        val s = source()
        runBlocking { s.requestSwap("sch-main", "u-2", now, now + day) }
        assertEquals(1, s.swaps.size)
        for (bad in listOf(Triple("sch-main", "u-1", now + day), Triple("sch-main", "nobody", now + day), Triple("other", "u-2", now + day), Triple("sch-main", "u-2", now - day))) {
            try {
                runBlocking { s.requestSwap(bad.first, bad.second, now, bad.third) }
                fail("accepted: $bad")
            } catch (e: ApiException) {
                assertEquals(ApiErrorCode.VALIDATION_FAILED, e.code)
            }
        }
        assertEquals(1, s.swaps.size)
    }

    @Test
    fun offlineFailsLikeALostConnection() {
        val s = source().also { it.offline = true }
        try {
            runBlocking { s.schedules() }
            fail("should fail")
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.NETWORK, e.code)
        }
    }
}
