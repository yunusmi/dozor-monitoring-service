package dev.dozor.core.offline

import dev.dozor.core.api.ApiErrorCode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId
import java.time.ZonedDateTime
import java.util.Locale

/** What the banner says, and the time it shows. */
class OfflineStatusTest {
    private val at = 1_000L

    @Test
    fun onlyNoAnswerAtAllIsNoConnection() {
        assertTrue(OfflineStatus.isNoConnection(ApiErrorCode.NETWORK))
        assertTrue(OfflineStatus.isNoConnection(ApiErrorCode.TIMEOUT))
        assertFalse(OfflineStatus.isNoConnection(ApiErrorCode.UNAVAILABLE)) // the server answered
        assertFalse(OfflineStatus.isNoConnection(ApiErrorCode.NOT_FOUND))
        assertFalse(OfflineStatus.isNoConnection(null))
    }

    @Test
    fun theBannerFollowsTheErrorAndWhereTheDataCameFrom() {
        assertEquals(StaleKind.NO_CONNECTION, OfflineStatus.of(ApiErrorCode.NETWORK, at, fromCache = true))
        assertEquals(StaleKind.NO_CONNECTION, OfflineStatus.of(ApiErrorCode.TIMEOUT, at, fromCache = false))
        assertEquals(StaleKind.REFRESH_FAILED, OfflineStatus.of(ApiErrorCode.INTERNAL, at, fromCache = false))
        assertEquals(StaleKind.CACHED, OfflineStatus.of(null, at, fromCache = true))
        assertNull(OfflineStatus.of(null, at, fromCache = false)) // this run's answer: fresh
    }

    @Test
    fun withNothingShownThereIsNoBanner() {
        // The screen shows its full error (or the spinner) then; a banner with no time would say nothing.
        assertNull(OfflineStatus.of(ApiErrorCode.NETWORK, null, fromCache = false))
        assertNull(OfflineStatus.of(null, null, fromCache = true))
    }

    private val moscow = ZoneId.of("Europe/Moscow")

    private fun millis(y: Int, mo: Int, d: Int, h: Int, mi: Int, zone: ZoneId = moscow) =
        ZonedDateTime.of(y, mo, d, h, mi, 0, 0, zone).toInstant().toEpochMilli()

    @Test
    fun dataOfTodayShowsTheTimeOnly() {
        val now = millis(2026, 12, 21, 9, 41)
        assertEquals("09:32", OfflineTime.label(millis(2026, 12, 21, 9, 32), now, moscow, Locale.forLanguageTag("ru")))
        assertEquals("00:00", OfflineTime.label(millis(2026, 12, 21, 0, 0), now, moscow, Locale.ENGLISH)) // exactly at midnight is today
    }

    @Test
    fun dataOfAnotherDayShowsTheDateToo() {
        val now = millis(2026, 12, 22, 0, 5)
        val label = OfflineTime.label(millis(2026, 12, 21, 23, 59), now, moscow, Locale.forLanguageTag("ru"))
        assertTrue(label, label.endsWith(" 23:59"))
        assertTrue(label, label.startsWith("21.12"))
    }

    @Test
    fun theDayIsTheDayOfThePhonesZone() {
        // 22:30 UTC on the 21st is 01:30 on the 22nd in Moscow: "today" there, "yesterday" in UTC.
        val at = millis(2026, 12, 21, 22, 30, ZoneId.of("UTC"))
        val now = millis(2026, 12, 22, 9, 0)
        assertEquals("01:30", OfflineTime.label(at, now, moscow, Locale.ENGLISH))
        assertTrue(OfflineTime.label(at, now, ZoneId.of("UTC"), Locale.ENGLISH).endsWith(" 22:30"))
    }
}
