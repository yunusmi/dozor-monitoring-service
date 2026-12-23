package dev.dozor.oncall

import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * T-398, B3 "В календарь": one shift of the viewer goes to the phone's calendar. No library and no permission: the screen hands the
 * event to the calendar app with `ACTION_INSERT` on `CalendarContract.Events` (the person confirms it there), and when no app takes
 * that intent it shares the same event as an iCalendar text (`text/calendar`, built by [ics]). Nothing is written by the app itself,
 * nothing reaches the server. Everything here is pure; the intents are built in the screen.
 */
data class CalendarEvent(
    val title: String,
    val description: String,
    val beginMillis: Long,
    val endMillis: Long,
    /** IANA zone of the schedule: the calendar shows the event in it when it supports event zones. */
    val timeZone: String,
    /** Stable per schedule, layer and start, so the same shift shared twice is the same event in a calendar that reads UIDs. */
    val uid: String,
)

/** Texts of the export; Russian by default, English for `lang_code` "en" (the string files belong to another task). */
data class CalendarTexts(
    val button: String,
    /** %1$s: schedule name. */
    val titlePrimary: String,
    val titleSecondary: String,
    /** %1$s: schedule name, %2$s: zone. */
    val description: String,
    val noApp: String,
    val shareTitle: String,
) {
    companion object {
        val RU = CalendarTexts(
            button = "В календарь",
            titlePrimary = "Дежурство: %1\$s",
            titleSecondary = "Резервное дежурство: %1\$s",
            description = "Смена в Dozor, расписание «%1\$s», часовой пояс %2\$s. Кто дежурит, решает сервер: при замене смены событие не обновится.",
            noApp = "Нет приложения календаря, которое примет событие",
            shareTitle = "Добавить смену в календарь",
        )
        val EN = CalendarTexts(
            button = "Add to calendar",
            titlePrimary = "On call: %1\$s",
            titleSecondary = "Backup on call: %1\$s",
            description = "Dozor shift, schedule \"%1\$s\", time zone %2\$s. The server decides who is on call: the event is not updated if the shift is swapped.",
            noApp = "No calendar app can take the event",
            shareTitle = "Add the shift to a calendar",
        )

        fun of(lang: String): CalendarTexts = if (lang == "en") EN else RU
    }
}

object CalendarExport {
    const val MAX_TITLE = 200
    const val MAX_DESCRIPTION = 1000
    const val MAX_LINE_OCTETS = 75
    private val SAFE_UID = Regex("[^A-Za-z0-9-]")

    /** The event of [shift]; null when the shift has no person or its times are not a real interval. */
    fun eventOf(shift: Shift, schedule: Schedule, texts: CalendarTexts): CalendarEvent? {
        if (shift.userId == null || shift.endMillis <= shift.startMillis) return null
        val name = clean(schedule.name).ifEmpty { schedule.id.take(8) }
        // An unknown zone name falls back to UTC (OnCallTime.zone); calendars know it as "UTC", not "Z".
        val zone = OnCallTime.zone(schedule.zoneId).let { if (it == ZoneOffset.UTC) "UTC" else it.id }
        val title = String.format(Locale.ROOT, if (shift.layer == LayerKind.PRIMARY) texts.titlePrimary else texts.titleSecondary, name)
        return CalendarEvent(
            title = title.take(MAX_TITLE),
            description = String.format(Locale.ROOT, texts.description, name, zone).take(MAX_DESCRIPTION),
            beginMillis = shift.startMillis,
            endMillis = shift.endMillis,
            timeZone = zone,
            uid = "shift-" + SAFE_UID.replace(schedule.id, "").take(64) + "-" + shift.layer.wire + "-" + shift.startMillis / 1000 + "@dozor",
        )
    }

    /** Text from the server, one line: control and invisible characters dropped, whitespace runs collapsed. */
    fun clean(value: String): String {
        val out = StringBuilder()
        var i = 0
        while (i < value.length) {
            val cp = value.codePointAt(i)
            i += Character.charCount(cp)
            when {
                Character.isWhitespace(cp) -> out.append(' ')
                Character.getType(cp) == Character.CONTROL.toInt() || Character.getType(cp) == Character.FORMAT.toInt() -> Unit
                else -> out.appendCodePoint(cp)
            }
        }
        return out.toString().replace(Regex(" {2,}"), " ").trim()
    }

    private val ICS_TIME: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmmss'Z'", Locale.ROOT).withZone(ZoneOffset.UTC)

    /**
     * RFC 5545: one VEVENT, times in UTC (no VTIMEZONE needed), CRLF line ends, text escaped (`\\`, `;`, `,`, newlines), lines folded
     * at 75 octets without splitting a UTF-8 character. [stampMillis] is DTSTAMP (when the file was made).
     */
    fun ics(event: CalendarEvent, stampMillis: Long): String {
        val lines = listOf(
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//Dozor//Android//RU",
            "CALSCALE:GREGORIAN",
            "METHOD:PUBLISH",
            "BEGIN:VEVENT",
            "UID:" + escape(event.uid),
            "DTSTAMP:" + ICS_TIME.format(Instant.ofEpochMilli(stampMillis)),
            "DTSTART:" + ICS_TIME.format(Instant.ofEpochMilli(event.beginMillis)),
            "DTEND:" + ICS_TIME.format(Instant.ofEpochMilli(event.endMillis)),
            "SUMMARY:" + escape(event.title),
            "DESCRIPTION:" + escape(event.description),
            "TRANSP:OPAQUE",
            "END:VEVENT",
            "END:VCALENDAR",
        )
        return lines.joinToString("") { fold(it) + "\r\n" }
    }

    fun escape(value: String): String =
        value.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,").replace("\r\n", "\\n").replace("\n", "\\n").replace("\r", "\\n")

    /** Splits a content line into pieces of at most 75 octets; every continuation starts with one space (which counts). */
    fun fold(line: String): String {
        val out = StringBuilder()
        var octets = 0
        var i = 0
        while (i < line.length) {
            val cp = line.codePointAt(i)
            val size = utf8Size(cp)
            if (octets + size > MAX_LINE_OCTETS) {
                out.append("\r\n ")
                octets = 1
            }
            out.appendCodePoint(cp)
            octets += size
            i += Character.charCount(cp)
        }
        return out.toString()
    }

    private fun utf8Size(cp: Int): Int = when {
        cp < 0x80 -> 1
        cp < 0x800 -> 2
        cp < 0x10000 -> 3
        else -> 4
    }
}
