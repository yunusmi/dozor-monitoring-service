package dev.dozor.profile

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.dozor.R
import dev.dozor.alerts.AlertSystem
import dev.dozor.alerts.SetupIssue
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorButton
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTextButton

/** The onboarding progress of M7/M8: [total] thin bars, the first [done] in the accent. */
@Composable
fun StepBars(done: Int, total: Int) {
    val c = Dozor.colors
    val label = stringResource(R.string.onboarding_step, done, total)
    Row(Modifier.fillMaxWidth().semantics { contentDescription = label }, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        repeat(total) { i ->
            Box(Modifier.weight(1f).height(3.dp).background(if (i < done) c.accent else c.fill, RoundedCornerShape(2.dp)))
        }
    }
}

/**
 * M8 "Проверим на деле": starts the test when it opens. [onboarding]: step 3 of 3 after sign-in (bars, "Пропустить"); otherwise
 * opened from the profile card "Тестовый алерт". [onClose] ends the screen either way; a running countdown is stopped first.
 */
@Composable
fun TestAlertScreen(vm: TestAlertViewModel, onboarding: Boolean, onClose: () -> Unit) {
    val c = Dozor.colors
    val context = LocalContext.current
    val state by vm.state.collectAsState()
    // Once per view model: a rotation re-runs this effect, and a finished test must not start again by itself.
    LaunchedEffect(Unit) { vm.startIfIdle() }
    val close = {
        vm.stop()
        onClose()
    }
    Column(
        Modifier
            .fillMaxSize()
            .background(c.bg)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = DozorSpacing.s8, vertical = DozorSpacing.s8),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s6),
    ) {
        if (onboarding) StepBars(done = 3, total = 3)
        Column(Modifier.padding(top = DozorSpacing.s4), verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3)) {
            Text(stringResource(R.string.test_title), style = Dozor.type.title, color = c.text)
            Text(stringResource(R.string.test_body, TestAlertLogic.DELAY_SECONDS), style = Dozor.type.body, color = c.textSecondary)
        }
        Countdown(state)
        Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s4)) {
            for (step in state.steps) StepLine(step, state.phase)
        }
        when (val p = state.phase) {
            TestAlertPhase.Delivered -> {
                Text(stringResource(R.string.test_heard), style = Dozor.type.caption, color = c.textSecondary)
                DozorTextButton(stringResource(R.string.alert_setup_open_settings), onClick = {
                    AlertSystem.open(context, AlertSystem.settingsIntent(context, SetupIssue.NO_DND_BYPASS))
                })
            }
            is TestAlertPhase.Failed -> DozorTextButton(stringResource(R.string.alert_setup_open_settings), onClick = {
                val issue = if (p.reason == TestAlertFailure.NOTIFICATIONS_OFF) SetupIssue.NOTIFICATIONS_OFF else SetupIssue.CRITICAL_CHANNEL_OFF
                AlertSystem.open(context, AlertSystem.settingsIntent(context, issue))
            })
            else -> Unit
        }
        Spacer(Modifier.height(DozorSpacing.s4))
        when (state.phase) {
            is TestAlertPhase.Counting -> DozorTextButton(stringResource(R.string.test_skip), onClick = close, modifier = Modifier.fillMaxWidth())
            else -> {
                DozorButton(stringResource(R.string.test_done), onClick = close)
                DozorTextButton(stringResource(R.string.test_again), onClick = vm::start, modifier = Modifier.fillMaxWidth())
            }
        }
    }
}

@Composable
private fun Countdown(state: TestAlertState) {
    val c = Dozor.colors
    val left = state.secondsLeft
    val description = stringResource(R.string.test_seconds_left, left)
    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
        Box(
            Modifier
                .padding(vertical = DozorSpacing.s6)
                .size(140.dp)
                .border(2.dp, c.accent, CircleShape)
                .semantics { contentDescription = description },
            contentAlignment = Alignment.Center,
        ) {
            when (state.phase) {
                TestAlertPhase.Delivered -> Icon(painterResource(R.drawable.ph_check), contentDescription = null, tint = c.text, modifier = Modifier.size(44.dp))
                is TestAlertPhase.Failed -> Icon(painterResource(R.drawable.ph_warning), contentDescription = null, tint = c.onProblem, modifier = Modifier.size(44.dp))
                else -> Text("$left", style = Dozor.type.title.copy(fontSize = 44.sp), color = c.text)
            }
        }
    }
}

@Composable
private fun StepLine(step: TestAlertStep, phase: TestAlertPhase) {
    val c = Dozor.colors
    val text = stringResource(
        when (step.kind) {
            TestAlertStep.Kind.LOCKED -> R.string.test_step_locked
            TestAlertStep.Kind.DND -> R.string.test_step_dnd
            TestAlertStep.Kind.ALERT -> when (step.state) {
                TestAlertStep.State.DONE -> R.string.test_step_delivered
                TestAlertStep.State.FAILED ->
                    if ((phase as? TestAlertPhase.Failed)?.reason == TestAlertFailure.CHANNEL_OFF) R.string.test_step_failed_channel
                    else R.string.test_step_failed_notifications
                else -> R.string.test_step_wait
            }
        },
    )
    val stateText = stringResource(
        when (step.state) {
            TestAlertStep.State.DONE -> R.string.onboarding_state_done
            TestAlertStep.State.FAILED -> R.string.onboarding_state_failed
            else -> R.string.onboarding_state_pending
        },
    )
    Row(
        Modifier.fillMaxWidth().semantics(mergeDescendants = true) {
            contentDescription = "$text, $stateText"
            if (step.kind == TestAlertStep.Kind.ALERT) liveRegion = LiveRegionMode.Polite
        },
        horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        StateMark(step.state)
        Text(text, style = Dozor.type.body, color = if (step.state == TestAlertStep.State.PENDING) c.textSecondary else c.text)
    }
}

/** ph-check-circle (done), a spinner (active), ph-warning (failed), an empty circle (pending). */
@Composable
fun StateMark(state: TestAlertStep.State) {
    val c = Dozor.colors
    when (state) {
        TestAlertStep.State.DONE -> Icon(painterResource(R.drawable.ph_check_circle), contentDescription = null, tint = c.accent, modifier = Modifier.size(22.dp))
        TestAlertStep.State.ACTIVE -> Box(Modifier.size(22.dp), contentAlignment = Alignment.Center) {
            CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = c.link)
        }
        TestAlertStep.State.FAILED -> Icon(painterResource(R.drawable.ph_warning), contentDescription = null, tint = c.onProblem, modifier = Modifier.size(22.dp))
        TestAlertStep.State.PENDING -> Box(Modifier.size(22.dp), contentAlignment = Alignment.Center) {
            Box(Modifier.size(18.dp).border(1.5.dp, c.textMuted, CircleShape).background(Color.Transparent, CircleShape))
        }
    }
}
