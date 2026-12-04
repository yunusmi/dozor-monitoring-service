package dev.dozor.widgets

/** What the on-call tile says, decided from the stored data and the clock at render time (so "in 2 days" stays right between updates). */
sealed interface OnCallView {
    /** On call now, until [atMillis]. */
    data class Now(val atMillis: Long) : OnCallView

    /** Not on call; the next shift starts at [atMillis]. */
    data class Next(val atMillis: Long) : OnCallView

    /** The schedule was read and holds no shift of this person in the loaded range. */
    data object NoShift : OnCallView

    /** No data yet, or what is stored is out of date (a shift that already ended). */
    data object Stale : OnCallView
}

enum class RelUnit { SOON, MINUTES, HOURS, DAYS }

/** A time ahead, rounded the way the mockup reads it: "in 2 days", "in 5 hours", "in 40 minutes", never "in now". */
data class Rel(val unit: RelUnit, val value: Int)

object WidgetLogic {
    private const val MINUTE = 60_000L
    private const val HOUR = 3_600_000L
    private const val DAY = 86_400_000L

    fun relative(deltaMillis: Long): Rel = when {
        deltaMillis < MINUTE -> Rel(RelUnit.SOON, 0)
        deltaMillis < 90 * MINUTE -> Rel(RelUnit.MINUTES, ((deltaMillis + MINUTE - 1) / MINUTE).toInt())
        deltaMillis < 36 * HOUR -> Rel(RelUnit.HOURS, ((deltaMillis + HOUR / 2) / HOUR).toInt())
        else -> Rel(RelUnit.DAYS, ((deltaMillis + DAY / 2) / DAY).toInt())
    }

    fun onCallView(data: OnCallWidgetData?, now: Long): OnCallView {
        if (data == null) return OnCallView.Stale
        val at = data.atMillis
        return when {
            at == null -> OnCallView.NoShift
            at <= now -> OnCallView.Stale
            data.onCallNow -> OnCallView.Now(at)
            else -> OnCallView.Next(at)
        }
    }

    /** The widgets show one data set per signed-in owner: nothing is shown without an owner (signed out). */
    fun signedIn(snapshot: WidgetSnapshot): Boolean = !snapshot.owner.isNullOrEmpty()
}
