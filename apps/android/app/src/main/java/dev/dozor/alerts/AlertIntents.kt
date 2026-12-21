package dev.dozor.alerts

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import dev.dozor.MainActivity

/**
 * Intents of the alert UI. Every one is explicit and wrapped in an IMMUTABLE PendingIntent. The action token travels only in the
 * extras of intents to components that are not exported (the receiver, D1); the one to MainActivity carries just the incident id.
 */
object AlertIntents {
    private const val EXTRA_PUSH = "dev.dozor.alerts.PUSH"
    private const val EXTRA_ACTION = "dev.dozor.alerts.ACTION"

    /** Read by MainActivity through [IncidentLinks.offer] to open the incident. */
    const val EXTRA_INCIDENT_ID = "dev.dozor.extra.INCIDENT_ID"
    const val EXTRA_INCIDENT_NUMBER = "dev.dozor.extra.INCIDENT_NUMBER"

    /** The account the page was sent to: [IncidentLinks] opens the incident only in that account's session (T-317). */
    const val EXTRA_RECIPIENT = "dev.dozor.extra.RECIPIENT"

    const val ACTION_ALERT = "dev.dozor.alerts.action.ALERT_ACTION"

    private const val FLAGS = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT

    fun putPush(intent: Intent, push: IncidentPush): Intent {
        val bundle = Bundle()
        PushParser.toData(push).forEach { (k, v) -> bundle.putString(k, v) }
        return intent.putExtra(EXTRA_PUSH, bundle)
    }

    fun pushOf(intent: Intent?): IncidentPush? {
        val bundle = intent?.getBundleExtra(EXTRA_PUSH) ?: return null
        val data = bundle.keySet().mapNotNull { k -> bundle.getString(k)?.let { k to it } }.toMap()
        return PushParser.parse(data) as? IncidentPush
    }

    fun actionOf(intent: Intent?): AlertAction? {
        val name = intent?.getStringExtra(EXTRA_ACTION) ?: return null
        return AlertAction.entries.firstOrNull { it.name == name }
    }

    /**
     * A notification button. The data URI makes each (incident, button) its own PendingIntent, so the buttons of two incidents
     * never share extras (and so never share a token).
     */
    fun actionPending(context: Context, push: IncidentPush, action: AlertAction): PendingIntent {
        val intent = Intent(context, AlertActionReceiver::class.java)
            .setAction(ACTION_ALERT)
            .setData(Uri.parse("dozor-alert://incident/${push.incidentId}/${action.name.lowercase()}"))
            .putExtra(EXTRA_ACTION, action.name)
        putPush(intent, push)
        return PendingIntent.getBroadcast(context, requestCode(push.incidentId, action.ordinal + 1), intent, FLAGS)
    }

    /** D1, as the full-screen intent and as the tap on a critical notification. */
    fun fullScreenPending(context: Context, push: IncidentPush): PendingIntent {
        val intent = Intent(context, CriticalAlertActivity::class.java)
            .setData(Uri.parse("dozor-alert://incident/${push.incidentId}/screen"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_USER_ACTION)
        putPush(intent, push)
        return PendingIntent.getActivity(context, requestCode(push.incidentId, 0), intent, FLAGS)
    }

    /**
     * The app, at the incident when [incidentId] is given; it opens only in the session of [recipient], the account the page was sent
     * to ([IncidentLinks]). SINGLE_TOP: a running app gets it in onNewIntent, not a new screen.
     */
    fun openAppIntent(context: Context, incidentId: String?, number: Long = 0L, recipient: String? = null): Intent =
        Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .apply {
                if (incidentId != null) {
                    putExtra(EXTRA_INCIDENT_ID, incidentId)
                    putExtra(EXTRA_INCIDENT_NUMBER, number)
                    if (recipient != null) putExtra(EXTRA_RECIPIENT, recipient)
                }
            }

    fun openAppPending(context: Context, incidentId: String?, number: Long = 0L, recipient: String? = null): PendingIntent {
        val intent = openAppIntent(context, incidentId, number, recipient)
        if (incidentId != null) intent.data = Uri.parse("dozor-alert://incident/$incidentId/open")
        return PendingIntent.getActivity(context, requestCode(incidentId ?: "", 7), intent, FLAGS)
    }

    private fun requestCode(incidentId: String, slot: Int): Int = (incidentId.hashCode() and 0x0FFFFFFF) * 8 + slot
}
