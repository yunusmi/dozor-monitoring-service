package dev.dozor.alerts

import android.annotation.SuppressLint
import android.app.Notification
import android.content.Context
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import dev.dozor.R
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.incidents.Severity

/**
 * Draws the pushes (D2) and the outcome of a button. One notification per incident ([AlertRouting.incidentId]): an escalation or a
 * recovery replaces the earlier page, and the outcome of a press replaces the page it was pressed on (silently, without buttons:
 * the token in them is spent).
 */
class AlertNotifier(private val context: Context, private val clock: () -> Long = System::currentTimeMillis) {
    private val manager = NotificationManagerCompat.from(context)

    @Volatile
    private var channelsReady = false

    private fun ensureChannels() {
        if (channelsReady) return
        AlertSystem.ensureChannels(context)
        channelsReady = true
    }

    fun show(push: AlertPush) {
        ensureChannels()
        val plan = AlertRouting.plan(push)
        val notification = when (push) {
            is IncidentPush -> incident(push, plan)
            is NoticePush -> notice(push, plan)
        }
        post(plan.notificationId, notification)
    }

    private fun incident(push: IncidentPush, plan: AlertPlan): Notification {
        val critical = plan.channel == AlertChannel.CRITICAL
        val kicker = kicker(push)
        val title = push.alertTitle.ifEmpty { push.title.ifEmpty { kicker } }
        val body = push.alertBody.ifEmpty { push.title }
        val b = baseBuilder(plan.channel)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setSubText(context.getString(R.string.incident_number, push.number))
            .setPriority(if (plan.channel.importance == Importance.HIGH) NotificationCompat.PRIORITY_MAX else NotificationCompat.PRIORITY_DEFAULT)
            .setVisibility(if (plan.publicOnLockScreen) NotificationCompat.VISIBILITY_PUBLIC else NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion(plan.channel, kicker))
            .setAutoCancel(!critical)
            .setContentIntent(
                if (critical) {
                    AlertIntents.fullScreenPending(context, push)
                } else {
                    AlertIntents.openAppPending(context, push.incidentId, push.number, push.recipient)
                },
            )
        if (critical) b.setCategory(NotificationCompat.CATEGORY_ALARM)
        // The system decides: the D1 screen when the phone is locked or idle and the app may use full-screen intents, else a heads-up.
        if (plan.fullScreen) b.setFullScreenIntent(AlertIntents.fullScreenPending(context, push), true)
        val escalateAt = push.escalateAtMillis
        if (escalateAt != null && escalateAt > clock() && push.actionToken != null) {
            // D2 "эскалация через 4:12": the shade counts down by itself.
            b.setWhen(escalateAt).setShowWhen(true).setUsesChronometer(true).setChronometerCountDown(true)
        }
        for (action in plan.actions) {
            b.addAction(iconOf(action), label(action), AlertIntents.actionPending(context, push, action))
        }
        return b.build()
    }

    private fun notice(push: NoticePush, plan: AlertPlan): Notification =
        baseBuilder(plan.channel)
            .setContentTitle(push.alertTitle.ifEmpty { context.getString(R.string.app_name) })
            .setContentText(push.alertBody)
            .setStyle(NotificationCompat.BigTextStyle().bigText(push.alertBody))
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion(plan.channel, context.getString(R.string.app_name)))
            .setAutoCancel(true)
            .setContentIntent(AlertIntents.openAppPending(context, null))
            .build()

    /**
     * A page that is not the signed-in account's ([PageIntake.SIGN_IN_NOTICE]): "sign in to answer" and nothing of the page, no
     * texts, no number, no buttons, no full-screen alert, and a tap opens the app without an incident. One notice for all such pages
     * ([AlertRouting.SIGN_IN_NOTICE_ID]), on the Warnings channel; it sounds once while it stays in the shade.
     */
    fun showSignInNotice() {
        ensureChannels()
        val n = baseBuilder(AlertChannel.WARNINGS)
            .setContentTitle(context.getString(R.string.app_name))
            .setContentText(context.getString(R.string.alert_sign_in))
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC) // nothing private in it
            .setContentIntent(AlertIntents.openAppPending(context, null))
            .build()
        post(AlertRouting.SIGN_IN_NOTICE_ID, n)
    }

    /**
     * A press is on its way: the buttons go away at once, so the spent token cannot be pressed twice. Bounded: if the process dies
     * before the outcome, the "sending" line does not stay forever (a tap opens the incident).
     */
    fun showSending(target: ActionTarget) {
        post(
            AlertRouting.incidentId(target.incidentId),
            quiet(target, context.getString(R.string.alert_sending), timeoutMillis = SENDING_TIMEOUT_MILLIS),
        )
    }

    /** The receiver's time ran out before the outcome: say so, and let a tap open the incident. Replaced by the outcome if it comes. */
    fun showStillSending(target: ActionTarget) {
        post(AlertRouting.incidentId(target.incidentId), quiet(target, context.getString(R.string.alert_sending_slow), timeoutMillis = null))
    }

    /** The end of a press. Success goes away by itself after a few seconds; a problem stays, with a tap that opens the app. */
    fun showResult(target: ActionTarget, action: AlertAction, result: AlertResult) {
        val text = resultText(target, action, result)
        val transient = result is AlertResult.Done || result == AlertResult.AlreadyResolved
        post(AlertRouting.incidentId(target.incidentId), quiet(target, text, timeoutMillis = if (transient) DONE_TIMEOUT_MILLIS else null))
    }

    fun resultText(target: ActionTarget, action: AlertAction, result: AlertResult): String = when (result) {
        is AlertResult.Done -> when (action) {
            AlertAction.ACK -> context.getString(R.string.alert_done_ack, target.number)
            AlertAction.ESCALATE -> context.getString(R.string.alert_done_escalate, target.number)
            AlertAction.SNOOZE -> context.getString(R.string.alert_done_snooze, target.number, AlertRouting.SNOOZE_MINUTES)
        }
        AlertResult.Queued -> context.getString(R.string.alert_queued)
        AlertResult.AlreadyResolved -> context.getString(R.string.alert_already_resolved, target.number)
        is AlertResult.Refused -> context.getString(
            if (result.code == ApiErrorCode.FORBIDDEN || result.code == ApiErrorCode.INSUFFICIENT_SCOPE) R.string.alert_refused_role
            else R.string.alert_refused,
        )
        AlertResult.SignInNeeded -> context.getString(R.string.alert_sign_in)
        AlertResult.Offline -> context.getString(R.string.alert_offline)
        AlertResult.OpenApp, AlertResult.NotSaved -> context.getString(R.string.alert_open_app)
    }

    fun cancel(incidentId: String) = manager.cancel(AlertRouting.incidentId(incidentId))

    /** Sign-out: nothing about the last account stays in the shade. */
    fun cancelAll() = manager.cancelAll()

    private fun quiet(target: ActionTarget, text: String, timeoutMillis: Long?): Notification {
        val b = baseBuilder(AlertChannel.WARNINGS)
            .setContentTitle(context.getString(R.string.incident_number, target.number))
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setContentIntent(AlertIntents.openAppPending(context, target.incidentId, target.number, target.recipient))
        if (timeoutMillis != null) b.setTimeoutAfter(timeoutMillis)
        return b.build()
    }

    private fun baseBuilder(channel: AlertChannel): NotificationCompat.Builder =
        NotificationCompat.Builder(context, channel.id)
            .setSmallIcon(R.drawable.ic_stat_dozor)
            .setColor(ACCENT)

    /** What the lock screen shows of a private notification: "КРИТИЧНО · INC-147", no texts from the server. */
    private fun publicVersion(channel: AlertChannel, title: String): Notification =
        baseBuilder(channel).setContentTitle(context.getString(R.string.app_name)).setContentText(title).build()

    fun kicker(push: IncidentPush): String =
        context.getString(if (push.severity == Severity.CRITICAL) R.string.alert_kicker_critical else R.string.alert_kicker_warning, push.number)

    fun label(action: AlertAction): String = when (action) {
        AlertAction.ACK -> context.getString(R.string.alert_action_ack)
        AlertAction.ESCALATE -> context.getString(R.string.alert_action_escalate)
        AlertAction.SNOOZE -> context.getString(R.string.alert_action_snooze, AlertRouting.SNOOZE_MINUTES)
    }

    private fun iconOf(action: AlertAction): Int = when (action) {
        AlertAction.ACK -> R.drawable.ph_check
        AlertAction.ESCALATE -> R.drawable.ph_arrow_up
        AlertAction.SNOOZE -> R.drawable.ph_clock
    }

    /** Without POST_NOTIFICATIONS (Android 13+) the system drops the post; the D5 card tells the person. */
    @SuppressLint("MissingPermission") // checked by the system; a refusal is caught below
    private fun post(id: Int, notification: Notification) {
        try {
            manager.notify(id, notification)
        } catch (e: SecurityException) {
            // notifications not allowed
        }
    }

    companion object {
        /** Nocturne accent (dark). */
        private const val ACCENT = 0xFF9184D9.toInt()
        const val DONE_TIMEOUT_MILLIS = 8_000L

        /** Longer than any press can take while the process lives. */
        const val SENDING_TIMEOUT_MILLIS = 60_000L
    }
}
