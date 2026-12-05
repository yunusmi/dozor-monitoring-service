package dev.dozor.alerts

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import dev.dozor.R
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTextButton
import kotlinx.coroutines.launch

/**
 * The in-app side of D5: what still keeps a critical page from waking the person, each with the settings page that fixes it, the
 * battery hint of the mockup, and a link to the system channel list. Re-read every time the screen comes back (the person returns
 * from the settings), which also re-submits the channels and refreshes `critical_allowed` on the server.
 * Meant for the profile screen; see the T-112 report for the one-line wiring.
 */
@Composable
fun CriticalAlertsSetupCard(modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var state by remember { mutableStateOf<DeviceAlertState?>(null) }

    fun refresh() {
        AlertSystem.ensureChannels(context)
        state = AlertSystem.state(context)
        val graph = AlertsRuntime.graph(context)
        scope.launch { graph.syncRegistration() }
    }

    val askPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) refresh() else AlertSystem.open(context, AlertSystem.appNotificationSettings(context.packageName))
    }

    LifecycleResumeEffect(Unit) {
        refresh()
        onPauseOrDispose { }
    }

    val current = state ?: return
    val issues = AlertReadiness.issues(current)
    val c = Dozor.colors
    Column(
        modifier.fillMaxWidth().border(1.dp, if (issues.isEmpty()) c.outline else c.accent, Dozor.shapes.lg).padding(DozorSpacing.s6),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3),
    ) {
        Text(stringResource(R.string.alert_setup_title), style = Dozor.type.section, color = c.text)
        if (issues.isEmpty()) {
            Text(stringResource(R.string.alert_setup_ready), style = Dozor.type.body, color = c.textSecondary)
        }
        for (issue in issues) {
            val (title, body) = setupTexts(issue)
            Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s1)) {
                Text(stringResource(title), style = Dozor.type.bodyMedium, color = c.text)
                Text(stringResource(body), style = Dozor.type.caption, color = c.textSecondary)
                DozorTextButton(stringResource(R.string.alert_setup_open_settings), onClick = {
                    val needsRuntimePermission = issue == SetupIssue.NOTIFICATIONS_OFF &&
                        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                    if (needsRuntimePermission) askPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
                    else AlertSystem.open(context, AlertSystem.settingsIntent(context, issue))
                })
            }
        }
        DozorTextButton(stringResource(R.string.alert_setup_channels), onClick = {
            AlertSystem.open(context, AlertSystem.appNotificationSettings(context.packageName))
        })
    }
}

private fun setupTexts(issue: SetupIssue): Pair<Int, Int> = when (issue) {
    SetupIssue.NOTIFICATIONS_OFF -> R.string.alert_setup_notifications_title to R.string.alert_setup_notifications_body
    SetupIssue.CRITICAL_CHANNEL_OFF -> R.string.alert_setup_channel_title to R.string.alert_setup_channel_body
    SetupIssue.NO_DND_BYPASS -> R.string.alert_setup_dnd_title to R.string.alert_setup_dnd_body
    SetupIssue.NO_FULL_SCREEN -> R.string.alert_setup_full_screen_title to R.string.alert_setup_full_screen_body
    SetupIssue.BATTERY_OPTIMIZED -> R.string.alert_setup_battery_title to R.string.alert_setup_battery_body
}
