package dev.dozor.oncall

import java.time.DateTimeException
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.util.Locale

/**
 * On-call times are shown in the zone of the schedule and, when that reads differently, in the viewer's zone.
 * Everything goes through java.time, so a daylight-saving change is applied at the instant it happens, not at "now".
 */
object OnCallTime {

    private val DOW_RU = listOf("\u043f\u043d", "\u0432\u0442", "\u0441\u0440", "\u0447\u0442", "\u043f\u0442", "\u0441\u0431", "\u0432\u0441")
    private val DOW_EN = listOf("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
    private val MONTH_RU = listOf(
        "\u044f\u043d\u0432", "\u0444\u0435\u0432", "\u043c\u0430\u0440", "\u0430\u043f\u0440", "\u043c\u0430\u044f", "\u0438\u044e\u043d",
        "\u0438\u044e\u043b", "\u0430\u0432\u0433", "\u0441\u0435\u043d", "\u043e\u043a\u0442", "\u043d\u043e\u044f", "\u0434\u0435\u043a",
    )
    private val MONTH_EN = listOf("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")

    /** A zone from its IANA name; an unknown or empty name falls back to UTC instead of failing a screen. */
    fun zone(id: String?): ZoneId {
        if (id.isNullOrBlank()) return ZoneOffset.UTC
        return try {
            ZoneId.of(id.trim())
        } catch (e: DateTimeException) {
            ZoneOffset.UTC
        }
    }

    /** `пт 5 дек, 10:00` / `Fri 5 Dec, 10:00` in [zone]. [lang] is "ru" or anything else for English. */
    fun format(millis: Long, zone: ZoneId, lang: String): String {
        val t = ZonedDateTime.ofInstant(Instant.ofEpochMilli(millis), zone)
        val ru = lang == "ru"
        val dow = (if (ru) DOW_RU else DOW_EN)[t.dayOfWeek.value - 1]
        val month = (if (ru) MONTH_RU else MONTH_EN)[t.monthValue - 1]
        return String.format(Locale.ROOT, "%s %d %s, %02d:%02d", dow, t.dayOfMonth, month, t.hour, t.minute)
    }

    /** `пт 10:00` / `Fri 10:00`: the short form of a widget line. */
    fun formatShort(millis: Long, zone: ZoneId, lang: String): String {
        val t = ZonedDateTime.ofInstant(Instant.ofEpochMilli(millis), zone)
        val dow = (if (lang == "ru") DOW_RU else DOW_EN)[t.dayOfWeek.value - 1]
        return String.format(Locale.ROOT, "%s %02d:%02d", dow, t.hour, t.minute)
    }

    /** `UTC`, `UTC+3`, `UTC+5:30`, `UTC-4`: the offset that is in force at [millis] in [zone]. */
    fun offsetLabel(millis: Long, zone: ZoneId): String {
        val seconds = zone.rules.getOffset(Instant.ofEpochMilli(millis)).totalSeconds
        if (seconds == 0) return "UTC"
        val sign = if (seconds < 0) "-" else "+"
        val abs = Math.abs(seconds)
        val h = abs / 3600
        val m = (abs % 3600) / 60
        return if (m == 0) "UTC$sign$h" else String.format(Locale.ROOT, "UTC%s%d:%02d", sign, h, m)
    }

    /** One instant, as the schedule reads it and as the viewer reads it. [viewer] is null when both read the same. */
    data class Dual(val schedule: String, val viewer: String?)

    fun dual(millis: Long, scheduleZone: ZoneId, viewerZone: ZoneId, lang: String): Dual {
        val s = format(millis, scheduleZone, lang)
        val v = format(millis, viewerZone, lang)
        val same = s == v && offsetLabel(millis, scheduleZone) == offsetLabel(millis, viewerZone)
        return Dual(
            schedule = s + " (" + offsetLabel(millis, scheduleZone) + ")",
            viewer = if (same) null else v + " (" + offsetLabel(millis, viewerZone) + ")",
        )
    }

    /** The instant as the contract wants it: ISO 8601 UTC, whole seconds. */
    fun iso(millis: Long): String = Instant.ofEpochMilli(millis).let { Instant.ofEpochSecond(it.epochSecond) }.toString()
}
