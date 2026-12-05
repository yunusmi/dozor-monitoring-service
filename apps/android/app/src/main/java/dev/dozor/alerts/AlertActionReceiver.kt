package dev.dozor.alerts

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * The Ack, Escalate and Snooze buttons of a notification (D2). Not exported: only our own immutable PendingIntents reach it.
 * It never starts an activity (Android 12 forbids notification trampolines); the outcome is shown in the notification itself.
 * The work runs on the graph's scope and the receiver keeps the process alive for at most [BUDGET_MILLIS]; a slower press still
 * finishes if the process survives, and a press that did not reach the server is in the session's offline queue anyway.
 */
class AlertActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != AlertIntents.ACTION_ALERT) return
        val action = AlertIntents.actionOf(intent) ?: return
        val push = AlertIntents.pushOf(intent) ?: return
        val graph = AlertsRuntime.graph(context)
        val pending = goAsync()
        val work = graph.act(ActionTarget.of(push), action)
        graph.scope.launch {
            try {
                withTimeoutOrNull(BUDGET_MILLIS) { work.await() }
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
