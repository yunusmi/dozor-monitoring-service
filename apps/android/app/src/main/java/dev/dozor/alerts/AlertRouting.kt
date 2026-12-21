package dev.dozor.alerts

/**
 * The notification channels of D5, in the order the system settings list them. [id] is LOCAL and stable forever: Android keeps a
 * channel's user settings (and its DND bypass) under its id, and an app cannot raise a channel's importance or sound later, so a
 * change of those needs a new id (_v2). It is deliberately not the wire value: the server's "critical" ([PushKeys.CRITICAL_CHANNEL],
 * contracts ANDROID_CRITICAL_CHANNEL) only selects [CRITICAL] in [AlertRouting.channelOf].
 * [SHIFT_REMINDERS] gets the `shift_reminder` notice of the worker (24 h before a shift).
 */
enum class AlertChannel(val id: String, val importance: Importance, val bypassDnd: Boolean) {
    CRITICAL("critical_v1", Importance.HIGH, bypassDnd = true),
    ESCALATIONS("escalations", Importance.HIGH, bypassDnd = false),
    WARNINGS("warnings", Importance.DEFAULT, bypassDnd = false),
    RECOVERY("recovery", Importance.LOW, bypassDnd = false),
    SHIFT_REMINDERS("shift_reminders", Importance.DEFAULT, bypassDnd = false),
}

/** NotificationManager importance, kept platform-free so the routing is a plain JVM test. */
enum class Importance { LOW, DEFAULT, HIGH }

/** The buttons of an incident notification (contracts PUSH_ACTIONS), in the order D1 and D2 show them. */
enum class AlertAction { ACK, ESCALATE, SNOOZE }

/** How one push is drawn. */
data class AlertPlan(
    val channel: AlertChannel,
    /** Ask for the D1 full-screen activity. The system shows a heads-up instead when the app may not use full-screen intents. */
    val fullScreen: Boolean,
    val actions: List<AlertAction>,
    /** Over the lock screen with its text (D1 shows it there); otherwise only "Dozor · INC-147" until the phone is unlocked. */
    val publicOnLockScreen: Boolean,
    /** Notification id: one per incident, so a later push of the same incident (escalation, recovery) replaces the earlier one. */
    val notificationId: Int,
)

/** Push to [AlertPlan]. Pure: unit-tested. */
object AlertRouting {
    /** D1: "10 мин". The contract allows 1..1440. */
    const val SNOOZE_MINUTES = 10

    fun plan(push: AlertPush): AlertPlan = when (push) {
        // A page without an incident (a policy with nobody to page, for example) is a configuration problem: an ordinary notice.
        // A shift reminder (worker notifier/oncall texts.ts, event shift_reminder) goes to its own D5 channel; still no buttons.
        is NoticePush -> AlertPlan(
            channel = if (push.event == PushKeys.EVENT_SHIFT_REMINDER) AlertChannel.SHIFT_REMINDERS else AlertChannel.WARNINGS,
            fullScreen = false,
            actions = emptyList(),
            publicOnLockScreen = false,
            notificationId = noticeId(push.event),
        )
        is IncidentPush -> {
            val channel = channelOf(push)
            val actionable = push.actionToken != null
            AlertPlan(
                channel = channel,
                fullScreen = channel == AlertChannel.CRITICAL,
                actions = if (actionable) AlertAction.entries.toList() else emptyList(),
                publicOnLockScreen = channel == AlertChannel.CRITICAL,
                notificationId = incidentId(push.incidentId),
            )
        }
    }

    /**
     * The server decides what is critical (`channel: critical`, priority HIGH): a critical incident that still asks for action.
     * The app never promotes a push to the critical channel on its own, so a recovery or a resolved incident can never ring through
     * Do Not Disturb. An escalation (the incident passed to this person) is loud but does not bypass DND.
     */
    fun channelOf(push: IncidentPush): AlertChannel = when {
        push.event == PushKeys.EVENT_RECOVERY -> AlertChannel.RECOVERY
        push.criticalChannel -> AlertChannel.CRITICAL
        push.event == PushKeys.EVENT_ESCALATION -> AlertChannel.ESCALATIONS
        else -> AlertChannel.WARNINGS
    }

    /** The one "sign in to answer" notice of pages for another account (T-317). Neither an incident (odd) nor a notice (even, > 0). */
    const val SIGN_IN_NOTICE_ID = 0

    /** Stable, positive, and never the id of a notice (odd ids are incidents, even ones notices). */
    fun incidentId(incidentId: String): Int = (incidentId.lowercase().hashCode() and 0x3FFFFFFF) * 2 + 1

    /** Even and never [SIGN_IN_NOTICE_ID]. */
    fun noticeId(event: String): Int = ((event.hashCode() and 0x3FFFFFFF) * 2).takeIf { it != SIGN_IN_NOTICE_ID } ?: 2
}
