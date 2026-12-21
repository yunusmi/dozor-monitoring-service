package dev.dozor.alerts

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * The Ack, Escalate and Snooze buttons of a notification (D2). Not exported: only our own immutable PendingIntents reach it.
 * It never starts an activity (Android 12 forbids notification trampolines); the outcome is shown in the notification itself.
 * The receiver keeps the process alive for at most [BUDGET_MILLIS]. Only the token request and the level lookup of a press are
 * bounded (3.5 s each, see [AlertActionHandler]); the session step after them (its own request, then its offline queue) is not, by
 * design: a timeout there could drop an action or leave it unknown whether it was queued. So a press is NOT guaranteed to end
 * inside [BUDGET_MILLIS]. When the time runs out, the shade says that the answer has not come and offers to open the incident, and
 * the press goes on for as long as the system keeps the process; the outcome replaces that line if it comes. If the system kills
 * the process first, the action may or may not have reached the server or the queue: the incident screen shows which.
 */
class AlertActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != AlertIntents.ACTION_ALERT) return
        val action = AlertIntents.actionOf(intent) ?: return
        val push = AlertIntents.pushOf(intent) ?: return
        val graph = AlertsRuntime.graph(context)
        if (!graph.isForThisAccount(push)) {
            // Another account's page (T-317): nothing is sent, and nothing of it stays in the shade. The handler checks again.
            graph.notifier.cancel(push.incidentId)
            graph.notifier.showSignInNotice()
            return
        }
        val pending = goAsync()
        val target = ActionTarget.of(push)
        val press = graph.act(target, action)
        graph.scope.launch {
            try {
                if (withTimeoutOrNull(BUDGET_MILLIS) { press.result.await() } == null) graph.stillSending(target, press)
            } finally {
                pending.finish()
            }
        }
    }

    companion object {
        /** How long the receiver holds the process: below the 10 s a receiver may take. Not a bound on the press itself. */
        const val BUDGET_MILLIS = 9_000L
    }
}
