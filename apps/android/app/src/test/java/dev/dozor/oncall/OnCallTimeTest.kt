package dev.dozor.oncall

import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class OnCallTimeTest {
    private val moscow = ZoneId.of("Europe/Moscow")
    private val berlin = ZoneId.of("Europe/Berlin")
    private val newYork = ZoneId.of("America/New_York")

    private fun at(zone: ZoneId, y: Int, mo: Int, d: Int, h: Int, mi: Int = 0) =
        ZonedDateTime.of(y, mo, d, h, mi, 0, 0, zone).toInstant().toEpochMilli()

    @Test
    fun anUnknownOrEmptyZoneFallsBackToUtc() {
        assertEquals("Z", OnCallTime.zone(null).id)
        assertEquals("Z", OnCallTime.zone("Not/AZone").id)
        assertEquals("Z", OnCallTime.zone("  ").id)
        assertEquals("Europe/Berlin", OnCallTime.zone(" Europe/Berlin ").id)
    }

    @Test
    fun formatsInRussianAndEnglish() {
        val t = at(moscow, 2026, 12, 4, 10) // a Friday
        assertEquals("\u043f\u0442 4 \u0434\u0435\u043a, 10:00", OnCallTime.format(t, moscow, "ru"))
        assertEquals("Fri 4 Dec, 10:00", OnCallTime.format(t, moscow, "en"))
        assertEquals("Fri 4 Dec, 07:00", OnCallTime.format(t, ZoneId.of("UTC"), "en"))
    }

    @Test
    fun theOffsetFollowsDaylightSavingAtTheInstant() {
        val winter = at(berlin, 2026, 3, 28, 12)
        val summer = at(berlin, 2026, 3, 30, 12)
        assertEquals("UTC+1", OnCallTime.offsetLabel(winter, berlin))
        assertEquals("UTC+2", OnCallTime.offsetLabel(summer, berlin))
        // The US changes on 2026-03-08, three weeks earlier than Europe.
        assertEquals("UTC-5", OnCallTime.offsetLabel(at(newYork, 2026, 3, 1, 12), newYork))
        assertEquals("UTC-4", OnCallTime.offsetLabel(at(newYork, 2026, 3, 28, 12), newYork))
    }

    @Test
    fun theSameLocalHandoverIsADifferentInstantAcrossTheClockChange() {
        // Friday 10:00 Berlin before and after the change of 2026-03-29: 9 and 8 UTC.
        val before = at(berlin, 2026, 3, 27, 10)
        val after = at(berlin, 2026, 4, 3, 10)
        assertEquals(9, Instant.ofEpochMilli(before).atZone(ZoneId.of("UTC")).hour)
        assertEquals(8, Instant.ofEpochMilli(after).atZone(ZoneId.of("UTC")).hour)
        assertEquals("Fri 27 Mar, 10:00", OnCallTime.format(before, berlin, "en"))
        assertEquals("Fri 3 Apr, 10:00", OnCallTime.format(after, berlin, "en"))
    }

    @Test
    fun theViewerLineIsShownOnlyWhenItReadsDifferently() {
        val t = at(moscow, 2026, 12, 4, 10)
        val same = OnCallTime.dual(t, moscow, moscow, "en")
        assertEquals("Fri 4 Dec, 10:00 (UTC+3)", same.schedule)
        assertNull(same.viewer)
        val other = OnCallTime.dual(t, moscow, berlin, "en")
        assertEquals("Fri 4 Dec, 08:00 (UTC+1)", other.viewer)
    }

    @Test
    fun theViewerLineCanDifferByTheDay() {
        val t = at(moscow, 2026, 12, 4, 3)
        val d = OnCallTime.dual(t, moscow, newYork, "en")
        assertNotNull(d.viewer)
        assertEquals("Thu 3 Dec, 19:00 (UTC-5)", d.viewer)
    }

    @Test
    fun halfHourOffsetsAndUtc() {
        val t = at(ZoneId.of("Asia/Kolkata"), 2026, 12, 4, 10)
        assertEquals("UTC+5:30", OnCallTime.offsetLabel(t, ZoneId.of("Asia/Kolkata")))
        assertEquals("UTC", OnCallTime.offsetLabel(t, ZoneId.of("UTC")))
    }

    @Test
    fun theContractTimestampIsUtcWholeSeconds() {
        assertEquals("2026-12-04T07:00:00Z", OnCallTime.iso(at(moscow, 2026, 12, 4, 10)))
        assertEquals("2026-12-04T07:00:00Z", OnCallTime.iso(at(moscow, 2026, 12, 4, 10) + 999))
    }

    @Test
    fun theShortFormHasNoDate() {
        val t = at(moscow, 2026, 12, 4, 10)
        assertEquals("Fri 10:00", OnCallTime.formatShort(t, moscow, "en"))
        assertEquals("пт 10:00", OnCallTime.formatShort(t, moscow, "ru"))
    }
}
