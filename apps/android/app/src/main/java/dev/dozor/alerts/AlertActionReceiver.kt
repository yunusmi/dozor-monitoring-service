package dev.dozor.alerts

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * The Ack, Escalate and Snooze buttons of a notification (D2). Not exported: only our own immutable PendingIntents reach it.
 * It never starts an activity (Android 12 forbids notification trampolines); the outcome is shown in the notification itself.
 * The receiver keeps the process alive for at most [BUDGET_MILLIS]. Each network step of a press is bounded (about 4 s, see
 * [AlertActionHandler]), so a press with no answer normally ends inside that time in the session's offline queue, when the session
 * may act for this page. If the time still runs out, the press goes on while the process lives, and the shade says that the answer
 * has not come and offers to open the incident; the outcome replaces that line if it comes.
 */
class AlertActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != AlertIntents.ACTION_ALERT) return
        val action = AlertIntents.actionOf(intent) ?: return
        val push = AlertIntents.pushOf(intent) ?: return
        val graph = AlertsRuntime.graph(context)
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
        /** Below the 10 s a receiver may hold the process. */
        const val BUDGET_MILLIS = 9_000L
    }
}
