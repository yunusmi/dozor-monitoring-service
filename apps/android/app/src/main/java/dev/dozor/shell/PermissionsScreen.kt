package dev.dozor.shell

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import dev.dozor.R
import dev.dozor.alerts.AlertSystem
import dev.dozor.alerts.AlertsRuntime
import dev.dozor.alerts.DeviceAlertState
import dev.dozor.alerts.SetupIssue
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorButton
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTextButton
import dev.dozor.profile.StateMark
import dev.dozor.profile.StepBars
import dev.dozor.profile.TestAlertStep
import kotlinx.coroutines.launch

/**
 * M7 "Чтобы алерт разбудил даже ночью", step 2 of 3 after sign-in: notifications (the Android 13 runtime permission) and critical
 * alerts (the critical channel, its Do Not Disturb bypass, the full-screen alert of Android 14). The main button fixes the next missing
 * one; when all are allowed it becomes "Дальше". [onNext] goes to M8, [onLater] skips the rest (the profile has the same settings).
 */
@Composable
fun PermissionsScreen(onNext: () -> Unit, onLater: () -> Unit) {
    val c = Dozor.colors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var state by remember { mutableStateOf<DeviceAlertState?>(null) }

    fun refresh() {
        AlertSystem.ensureChannels(context)
        state = AlertSystem.state(context)
        // The server learns at once whether this phone can be woken (`critical_allowed` of the device registration).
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

    val current = state
    val next = current?.let(PermissionOnboarding::nextIssue)
    Column(
        Modifier
            .fillMaxSize()
            .background(c.bg)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = DozorSpacing.s8, vertical = DozorSpacing.s8),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s6),
    ) {
        StepBars(done = 2, total = PermissionOnboarding.STEPS)
        Column(Modifier.padding(top = DozorSpacing.s4), verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3)) {
            Text(stringResource(R.string.onboarding_perm_title), style = Dozor.type.title, color = c.text)
            Text(stringResource(R.string.onboarding_perm_body), style = Dozor.type.body, color = c.textSecondary)
        }
        for (row in PermissionRow.entries) {
            PermissionCard(row, granted = current != null && PermissionOnboarding.granted(row, current), highlighted = row == PermissionRow.CRITICAL)
        }
        Spacer(Modifier.height(DozorSpacing.s4))
        if (current != null && next == null) {
            DozorButton(stringResource(R.string.onboarding_next), onClick = onNext)
        } else {
            DozorButton(stringResource(R.string.onboarding_perm_allow), enabled = current != null, onClick = {
                val issue = next ?: return@DozorButton
                val runtime = issue == SetupIssue.NOTIFICATIONS_OFF &&
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                    ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                if (runtime) askPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
                else AlertSystem.open(context, AlertSystem.settingsIntent(context, issue))
            })
            if (next != null) {
                Text(stringResource(fixHint(next)), style = Dozor.type.caption, color = c.textSecondary)
            }
            DozorTextButton(stringResource(R.string.onboarding_later), onClick = onLater, modifier = Modifier.fillMaxWidth())
        }
        Text(
            stringResource(R.string.onboarding_perm_later_hint),
            style = Dozor.type.caption,
            color = c.textMuted,
            textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

/** What the next tap of the main button does (the D5 texts of the alerts package). */
private fun fixHint(issue: SetupIssue): Int = when (issue) {
    SetupIssue.NOTIFICATIONS_OFF -> R.string.alert_setup_notifications_body
    SetupIssue.CRITICAL_CHANNEL_OFF -> R.string.alert_setup_channel_body
    SetupIssue.NO_DND_BYPASS -> R.string.alert_setup_dnd_body
    SetupIssue.NO_FULL_SCREEN -> R.string.alert_setup_full_screen_body
    SetupIssue.BATTERY_OPTIMIZED -> R.string.alert_setup_battery_body
}

@Composable
private fun PermissionCard(row: PermissionRow, granted: Boolean, highlighted: Boolean) {
    val c = Dozor.colors
    val (icon, title, sub) = when (row) {
        PermissionRow.CRITICAL -> Triple(R.drawable.ph_bell_ringing, R.string.onboarding_perm_critical, R.string.onboarding_perm_critical_sub)
        PermissionRow.NOTIFICATIONS -> Triple(R.drawable.ph_bell, R.string.onboarding_perm_notifications, R.string.onboarding_perm_notifications_sub)
    }
    val titleText = stringResource(title)
    val stateText = stringResource(if (granted) R.string.onboarding_state_done else R.string.onboarding_state_pending)
    Row(
        Modifier
            .fillMaxWidth()
            .background(c.surface, Dozor.shapes.md)
            .border(1.dp, if (highlighted && !granted) c.accent else c.outline, Dozor.shapes.md)
            .padding(DozorSpacing.s6)
            .semantics(mergeDescendants = true) { contentDescription = "$titleText, $stateText" },
        horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s6),
        verticalAlignment = Alignment.Top,
    ) {
        Icon(painterResource(icon), contentDescription = null, tint = c.accent, modifier = Modifier.size(24.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(titleText, style = Dozor.type.body, color = c.text)
            Text(stringResource(sub), style = Dozor.type.caption, color = c.textSecondary)
        }
        StateMark(if (granted) TestAlertStep.State.DONE else TestAlertStep.State.PENDING)
    }
}
