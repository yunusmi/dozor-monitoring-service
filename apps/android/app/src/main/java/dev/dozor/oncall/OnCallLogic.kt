package dev.dozor.oncall

/**
 * Pure rules for what the on-call screen shows. The server decides who is on call (Q-32 anchor date and ISO weekday,
 * Q-40 vacation and the two layers, Q-44 overrides); the app only reads the segments and presents them.
 */
object OnCallLogic {

    /**
     * Joins neighbours of one layer that are the same person (or the same "nobody") from the same source and touch each
     * other: a rotation the server cuts at a day boundary or a DST change reads as one shift.
     */
    fun merge(shifts: List<Shift>): List<Shift> {
        val out = ArrayList<Shift>()
        for (layer in LayerKind.entries) {
            var current: Shift? = null
            for (s in shifts.filter { it.layer == layer }.sortedBy { it.startMillis }) {
                val c = current
                if (c != null && c.userId == s.userId && c.nobody == s.nobody && c.source == s.source && s.startMillis <= c.endMillis) {
                    current = c.copy(endMillis = maxOf(c.endMillis, s.endMillis))
                } else {
                    if (c != null) out += c
                    current = s
                }
            }
            if (current != null) out += current
        }
        return out.sortedWith(compareBy<Shift> { it.startMillis }.thenBy { it.layer.ordinal })
    }

    fun current(shifts: List<Shift>, layer: LayerKind, now: Long): Shift? =
        merge(shifts).firstOrNull { it.layer == layer && it.contains(now) }

    /**
     * Q-40: nobody is on call in both layers at once. If a server ever sent the same person in both, the secondary one is
     * shown as empty rather than showing one person twice as "two people".
     */
    fun currentSecondary(shifts: List<Shift>, now: Long): Shift? {
        val primary = current(shifts, LayerKind.PRIMARY, now)
        val secondary = current(shifts, LayerKind.SECONDARY, now) ?: return null
        return if (primary?.userId != null && primary.userId == secondary.userId) null else secondary
    }

    /** True when [userId] is on call now in any layer. */
    fun onCallNow(shifts: List<Shift>, userId: String, now: Long): Boolean =
        merge(shifts).any { it.userId == userId && it.contains(now) }

    /** The shift of [userId] that is running now, else the next one that starts later; null when there is none in the loaded range. */
    fun mineCurrentOrNext(shifts: List<Shift>, userId: String, now: Long): Shift? =
        merge(shifts).filter { it.userId == userId && it.endMillis > now }.minWithOrNull(compareBy<Shift> { it.startMillis })

    /** Upcoming shifts of [userId] (not yet over), oldest first, at most [limit]. */
    fun mineUpcoming(shifts: List<Shift>, userId: String, now: Long, limit: Int): List<Shift> =
        merge(shifts).filter { it.userId == userId && it.endMillis > now }.take(limit)

    /** What follows the shift that is running now, per layer: shifts that start later, oldest first, at most [limit] each. */
    fun upcoming(shifts: List<Shift>, layer: LayerKind, now: Long, limit: Int): List<Shift> =
        merge(shifts).filter { it.layer == layer && it.startMillis > now }.take(limit)

    /** The people a shift can be offered to: members of the schedule except the viewer. */
    fun swapCandidates(memberIds: List<String>, me: String): List<String> = memberIds.filter { it != me }.distinct()

    /** A swap needs a time range that has not ended yet. */
    fun canSwap(shift: Shift, now: Long): Boolean = shift.userId != null && shift.endMillis > now
}
