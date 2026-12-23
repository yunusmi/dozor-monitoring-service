package dev.dozor.oncall

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

/** T-398: the shift event handed to the calendar (B3 "В календарь") and its iCalendar text. */
class CalendarExportTest {
    // The patterns of values/ and values-en/ (calendar_title_primary, calendar_title_secondary, calendar_description).
    private val RU = CalendarTexts("Дежурство: %1\$s", "Резервное дежурство: %1\$s", "Смена в Dozor, расписание «%1\$s», часовой пояс %2\$s.")
    private val EN = CalendarTexts("On call: %1\$s", "Backup on call: %1\$s", "Dozor shift, schedule \"%1\$s\", time zone %2\$s.")
    private val start = Instant.parse("2027-01-15T07:00:00Z").toEpochMilli()
    private val end = Instant.parse("2027-01-18T07:00:00Z").toEpochMilli()
    private val schedule = Schedule("sch-1", "Backend", null, "Europe/Moscow", 5, "10:00", listOf("u-1", "u-2"))
    private fun shift(layer: LayerKind = LayerKind.PRIMARY, user: String? = "u-1", s: Long = start, e: Long = end) =
        Shift(layer, user, if (user == null) NobodyReason.NO_LAYER else null, s, e, SegmentSource.LAYER)

    @Test
    fun theEventIsTheShiftInTheScheduleZone() {
        val event = CalendarExport.eventOf(shift(), schedule, RU)!!
        assertEquals("Дежурство: Backend", event.title)
        assertEquals(start, event.beginMillis)
        assertEquals(end, event.endMillis)
        assertEquals("Europe/Moscow", event.timeZone)
        assertTrue(event.description, event.description.contains("Backend") && event.description.contains("Europe/Moscow"))
        assertEquals("shift-sch-1-primary-${start / 1000}@dozor", event.uid)
        assertEquals("Backup on call: Backend", CalendarExport.eventOf(shift(LayerKind.SECONDARY), schedule, EN)!!.title)
    }

    @Test
    fun noEventForNobodyOrAnEmptyInterval() {
        assertNull(CalendarExport.eventOf(shift(user = null), schedule, RU))
        assertNull(CalendarExport.eventOf(shift(e = start), schedule, RU))
        assertNull(CalendarExport.eventOf(shift(e = start - 1), schedule, RU))
        // exactly one millisecond long is still an interval
        assertEquals(start + 1, CalendarExport.eventOf(shift(e = start + 1), schedule, RU)!!.endMillis)
    }

    @Test
    fun hostileOrOddScheduleNamesAreCleanedAndBounded() {
        val odd = schedule.copy(id = "a/b?c", name = " Back\u202Eend\n\tteam\u0000 ", zoneId = "Not/AZone")
        val event = CalendarExport.eventOf(shift(), odd, RU)!!
        assertEquals("Дежурство: Backend team", event.title)
        assertEquals("UTC", event.timeZone) // an unknown zone falls back to UTC, never fails
        assertFalse(event.uid.contains("/") || event.uid.contains("?"))
        val long = CalendarExport.eventOf(shift(), schedule.copy(name = "x".repeat(5000)), RU)!!
        assertEquals(CalendarExport.MAX_TITLE, long.title.length)
        assertTrue(long.description.length <= CalendarExport.MAX_DESCRIPTION)
        // a name of nothing but invisible characters falls back to the id
        assertEquals("Дежурство: sch-1", CalendarExport.eventOf(shift(), schedule.copy(name = "\u200B"), RU)!!.title)
    }

    @Test
    fun theIcsIsOneUtcEventWithCrlfAndEscapedText() {
        val event = CalendarEvent("On call; Backend, EU", "line 1\nline \\2", start, end, "Europe/Moscow", "shift-1@dozor")
        val ics = CalendarExport.ics(event, Instant.parse("2027-01-10T12:00:00Z").toEpochMilli())
        assertTrue(ics.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n"))
        assertTrue(ics.endsWith("END:VEVENT\r\nEND:VCALENDAR\r\n"))
        assertTrue(ics.contains("\r\nDTSTART:20270115T070000Z\r\n"))
        assertTrue(ics.contains("\r\nDTEND:20270118T070000Z\r\n"))
        assertTrue(ics.contains("\r\nDTSTAMP:20270110T120000Z\r\n"))
        assertTrue(ics.contains("\r\nSUMMARY:On call\\; Backend\\, EU\r\n"))
        assertTrue(ics.contains("\r\nDESCRIPTION:line 1\\nline \\\\2\r\n"))
        assertEquals(1, Regex("BEGIN:VEVENT").findAll(ics).count())
        // no bare LF anywhere
        assertFalse(ics.replace("\r\n", "").contains("\n"))
    }

    @Test
    fun longLinesAreFoldedAt75OctetsWithoutSplittingACharacter() {
        val ascii = "SUMMARY:" + "a".repeat(200)
        val folded = CalendarExport.fold(ascii)
        val parts = folded.split("\r\n")
        assertTrue(parts.all { it.toByteArray(Charsets.UTF_8).size <= CalendarExport.MAX_LINE_OCTETS })
        assertTrue(parts.drop(1).all { it.startsWith(" ") })
        assertEquals(ascii, parts.first() + parts.drop(1).joinToString("") { it.substring(1) })
        assertEquals(75, parts.first().length) // exactly at the limit, not one before

        val cyrillic = "SUMMARY:" + "ж".repeat(100) // 2 octets each
        val cParts = CalendarExport.fold(cyrillic).split("\r\n")
        assertTrue(cParts.all { it.toByteArray(Charsets.UTF_8).size <= CalendarExport.MAX_LINE_OCTETS })
        assertEquals(cyrillic, cParts.first() + cParts.drop(1).joinToString("") { it.substring(1) })
        val emoji = "X:" + "\uD83D\uDE80".repeat(40) // 4 octets, a surrogate pair each
        val eParts = CalendarExport.fold(emoji).split("\r\n")
        assertTrue(eParts.all { p -> p.none { Character.isSurrogate(it) } || p.count { Character.isHighSurrogate(it) } == p.count { Character.isLowSurrogate(it) } })
        assertEquals(emoji, eParts.first() + eParts.drop(1).joinToString("") { it.substring(1) })
        assertEquals("short", CalendarExport.fold("short"))
    }
}
