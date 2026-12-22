package dev.dozor.core.offline

import dev.dozor.core.api.ApiErrorCode
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

/** What the banner above a list says about the data under it. */
enum class StaleKind {
    /** The last refresh found no connection: "Нет связи · данные на 09:32". */
    NO_CONNECTION,

    /** The last refresh failed otherwise (the server answered an error): "Не удалось обновить · данные на 09:32". */
    REFRESH_FAILED,

    /** Saved data from an earlier run while the first refresh is on its way: "Данные на 09:32 · обновляем". */
    CACHED,
}

object OfflineStatus {
    /** No answer at all: the phone has no connection or the server cannot be reached. */
    fun isNoConnection(code: ApiErrorCode?): Boolean = code == ApiErrorCode.NETWORK || code == ApiErrorCode.TIMEOUT

    /**
     * The banner for a list that shows data from [dataAtMillis] (null: nothing is shown, so no banner; the screen shows its full
     * error or spinner instead). Data shown without an error and not from the cache is fresh: no banner.
     */
    fun of(error: ApiErrorCode?, dataAtMillis: Long?, fromCache: Boolean): StaleKind? = when {
        dataAtMillis == null -> null
        error != null && isNoConnection(error) -> StaleKind.NO_CONNECTION
        error != null -> StaleKind.REFRESH_FAILED
        fromCache -> StaleKind.CACHED
        else -> null
    }
}

/** "09:32" for data of today, else the short date too ("21.12.2026 09:32"): the time alone would hide that the data is from yesterday. */
object OfflineTime {
    private val TIME = DateTimeFormatter.ofPattern("HH:mm")

    fun label(atMillis: Long, nowMillis: Long, zone: ZoneId, locale: Locale): String {
        val at = Instant.ofEpochMilli(atMillis).atZone(zone)
        val today = Instant.ofEpochMilli(nowMillis).atZone(zone).toLocalDate()
        val time = at.format(TIME.withLocale(locale))
        if (at.toLocalDate() == today) return time
        return at.format(DateTimeFormatter.ofLocalizedDate(FormatStyle.SHORT).withLocale(locale)) + " " + time
    }
}
