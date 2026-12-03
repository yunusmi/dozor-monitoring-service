package dev.dozor.incidents

import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import java.util.Locale

/** Time arithmetic of the escalation countdown. Pure: the clock is always passed in. */
object Countdown {
    /**
     * Whole seconds until [escalateAtMillis], rounded up so the display never shows 0:00 before the moment; 0 once it has passed.
     * Null when there is no timer (no `escalate_at`).
     */
    fun secondsLeft(escalateAtMillis: Long?, nowMillis: Long): Long? {
        if (escalateAtMillis == null) return null
        val ms = escalateAtMillis - nowMillis
        return if (ms <= 0) 0 else (ms + 999) / 1000
    }

    /** `4:12`; with hours `1:02:05`. */
    fun format(seconds: Long): String {
        val s = seconds.coerceAtLeast(0)
        val h = s / 3600
        val m = (s % 3600) / 60
        val sec = s % 60
        return if (h > 0) String.format(Locale.ROOT, "%d:%02d:%02d", h, m, sec) else String.format(Locale.ROOT, "%d:%02d", m, sec)
    }

    /**
     * Only a TRIGGERED incident counts down: once somebody takes it, the policy no longer escalates it by timer
     * (a person can still escalate by hand, Q-40), and a resolved one has no timer.
     */
    fun applies(incident: Incident): Boolean = incident.status == IncidentStatus.TRIGGERED && incident.escalateAtMillis != null

    /**
     * Emits the seconds left now and after every [tick], and completes once it reaches 0.
     * The clock and the tick are injectable: a test advances a fake clock inside [tick] and needs no real waiting.
     */
    fun flowOf(
        escalateAtMillis: Long?,
        clock: () -> Long,
        tick: suspend () -> Unit = { delay(1000) },
    ): Flow<Long?> = flow {
        var left = secondsLeft(escalateAtMillis, clock())
        emit(left)
        while (left != null && left > 0) {
            tick()
            left = secondsLeft(escalateAtMillis, clock())
            emit(left)
        }
    }
}

/** How old an incident is, as a number and a unit; the screen picks the localized text. */
enum class AgeUnit { NOW, MINUTES, HOURS, DAYS }

data class Age(val unit: AgeUnit, val value: Long)

object Ages {
    fun of(sinceMillis: Long?, nowMillis: Long): Age? {
        if (sinceMillis == null) return null
        val minutes = ((nowMillis - sinceMillis) / 60_000).coerceAtLeast(0)
        return when {
            minutes < 1 -> Age(AgeUnit.NOW, 0)
            minutes < 60 -> Age(AgeUnit.MINUTES, minutes)
            minutes < 60 * 24 -> Age(AgeUnit.HOURS, minutes / 60)
            else -> Age(AgeUnit.DAYS, minutes / (60 * 24))
        }
    }
}
