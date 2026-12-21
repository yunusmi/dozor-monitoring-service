package dev.dozor.alerts

import android.app.KeyguardManager
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.widthIn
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
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import dev.dozor.R
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorTextButton
import dev.dozor.core.design.DozorTheme
import dev.dozor.incidents.Countdown
import dev.dozor.incidents.Severity
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

/**
 * D1: the full-screen alert over the lock screen. Started by the full-screen intent of a critical page (or a tap on it in the shade).
 * Not exported; one instance (singleTask): a page about another incident replaces what it shows.
 * The buttons act without unlocking, like the notification's (the token is bound to this incident and this person and lives 30
 * minutes). "Open the incident" asks to unlock first.
 */
class CriticalAlertActivity : ComponentActivity() {
    private var push by mutableStateOf<IncidentPush?>(null)

    /** Lets the screen go dark again: the alert is not a reason to keep a phone lit for long. */
    private val releaseScreen = Runnable { window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }

    override fun onCreate(savedInstanceState: Bundle?) {
        showOverLockScreen()
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val graph = AlertsRuntime.graph(this)
        // Only the account the page was sent to sees it here (T-317): a page of another account shows nothing and acts on nothing.
        val first = AlertIntents.pushOf(intent)?.takeIf { graph.isForThisAccount(it) }
        if (first == null) {
            finish()
            return
        }
        push = first
        keepScreenOnFor(first)
        setContent {
            DozorTheme(dark = true) {
                val current = push
                if (current != null) {
                    CriticalAlertRoute(current, graph, onFinish = { finish() }, onOpenApp = { openApp(current) })
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val graph = AlertsRuntime.graph(this)
        AlertIntents.pushOf(intent)?.takeIf { graph.isForThisAccount(it) }?.let {
            push = it
            keepScreenOnFor(it)
        }
    }

    override fun onDestroy() {
        window.decorView.removeCallbacks(releaseScreen)
        super.onDestroy()
    }

    /**
     * Keeps the screen on while the page can still be answered from here: only when it has buttons, and at most
     * [KEEP_SCREEN_ON_MILLIS], or less when the action token (30 minutes from the push) runs out sooner.
     */
    private fun keepScreenOnFor(page: IncidentPush) {
        val decor = window.decorView
        decor.removeCallbacks(releaseScreen)
        val received = page.receivedAtMillis
        val tokenLeft = if (received == null) KEEP_SCREEN_ON_MILLIS else received + TOKEN_LIFETIME_MILLIS - System.currentTimeMillis()
        val keepFor = minOf(KEEP_SCREEN_ON_MILLIS, tokenLeft)
        if (page.actionToken == null || keepFor <= 0) {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            return
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        decor.postDelayed(releaseScreen, keepFor)
    }

    private fun showOverLockScreen() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        }
    }

    private companion object {
        const val KEEP_SCREEN_ON_MILLIS = 3 * 60_000L

        /** The action token lives 30 minutes from the push (T-054). */
        const val TOKEN_LIFETIME_MILLIS = 30 * 60_000L
    }

    /** The incident screen holds more than a lock screen may show: unlock first. It opens only in the page recipient's session. */
    private fun openApp(page: IncidentPush) {
        val start = {
            startActivity(AlertIntents.openAppIntent(this, page.incidentId, page.number, page.recipient))
            finish()
        }
        val keyguard = getSystemService(KeyguardManager::class.java)
        if (keyguard != null && keyguard.isKeyguardLocked) {
            keyguard.requestDismissKeyguard(
                this,
                object : KeyguardManager.KeyguardDismissCallback() {
                    override fun onDismissSucceeded() = start()
                },
            )
        } else {
            start()
        }
    }
}

@Composable
private fun CriticalAlertRoute(push: IncidentPush, graph: AlertsGraph, onFinish: () -> Unit, onOpenApp: () -> Unit) {
    val scope = rememberCoroutineScope()
    var busy by remember(push.incidentId) { mutableStateOf<AlertAction?>(null) }
    var pressed by remember(push.incidentId) { mutableStateOf(false) }
    var message by remember(push.incidentId) { mutableStateOf<String?>(null) }

    // Closed elsewhere: taken in the shade, recovered, signed out. A press made here closes after showing its outcome instead.
    LaunchedEffect(push.incidentId) {
        graph.closedIncidents.collect { id ->
            if (!pressed && (id == push.incidentId || id == AlertsGraph.ALL)) onFinish()
        }
    }
    val secondsFlow = remember(push.escalateAtMillis) { Countdown.flowOf(push.escalateAtMillis, graph.clock) }
    val seconds by secondsFlow.collectAsState(initial = Countdown.secondsLeft(push.escalateAtMillis, graph.clock()))

    CriticalAlertScreen(
        push = push,
        secondsLeft = seconds,
        busy = busy,
        message = message,
        labels = AlertLabels(
            kicker = graph.notifier.kicker(push),
            escalate = graph.notifier.label(AlertAction.ESCALATE),
            snooze = stringResource(R.string.snooze_minutes, AlertRouting.SNOOZE_MINUTES),
        ),
        onAction = { action ->
            if (busy == null) {
                busy = action
                pressed = true
                message = null
                scope.launch {
                    val target = ActionTarget.of(push)
                    val result = graph.act(target, action).result.await()
                    message = graph.notifier.resultText(target, action, result)
                    busy = null
                    if (result is AlertResult.Done || result == AlertResult.Queued || result == AlertResult.AlreadyResolved) {
                        delay(CLOSE_DELAY_MILLIS)
                        onFinish()
                    } else {
                        pressed = false
                    }
                }
            }
        },
        onOpenApp = onOpenApp,
    )
}

private const val CLOSE_DELAY_MILLIS = 1_200L

/** Texts the screen gets from outside, so a preview needs no graph. */
data class AlertLabels(val kicker: String, val escalate: String, val snooze: String)

/** D1 layout: siren, kicker, title, body, countdown; Escalate, Take (swipe up), Snooze at the bottom. */
@Composable
fun CriticalAlertScreen(
    push: IncidentPush,
    secondsLeft: Long?,
    busy: AlertAction?,
    message: String?,
    labels: AlertLabels,
    onAction: (AlertAction) -> Unit,
    onOpenApp: () -> Unit,
) {
    val c = Dozor.colors
    val t = Dozor.type
    val glow = lerp(c.bg, c.accent, 0.3f)
    val actionable = push.actionToken != null
    Box(
        Modifier
            .fillMaxSize()
            .background(c.bg)
            .drawBehind {
                drawRect(
                    Brush.radialGradient(
                        0f to glow,
                        1f to c.bg,
                        center = Offset(size.width / 2f, 0f),
                        radius = size.height * 0.65f,
                    ),
                )
            }
            .safeDrawingPadding(),
    ) {
        Column(
            Modifier.fillMaxSize().padding(start = 28.dp, end = 28.dp, top = 48.dp, bottom = 40.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Column(
                Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(18.dp),
            ) {
                Box(
                    Modifier.size(76.dp).border(1.dp, c.accent, RoundedCornerShape(24.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(painterResource(R.drawable.ph_siren), contentDescription = null, tint = c.accent, modifier = Modifier.size(36.dp))
                }
                Text(
                    labels.kicker,
                    style = t.caption.copy(fontSize = 13.sp, letterSpacing = 0.08.em),
                    color = if (push.severity == Severity.CRITICAL) c.onProblem else c.textSecondary,
                    textAlign = TextAlign.Center,
                )
                Text(
                    push.title.ifEmpty { push.alertTitle },
                    style = t.title.copy(fontSize = 32.sp, lineHeight = 36.sp, fontWeight = FontWeight.Medium),
                    color = c.text,
                    textAlign = TextAlign.Center,
                    maxLines = 4,
                    overflow = TextOverflow.Ellipsis,
                )
                if (push.alertBody.isNotEmpty()) {
                    Text(
                        push.alertBody,
                        style = t.body.copy(fontSize = 15.sp, lineHeight = 22.sp),
                        color = c.textSecondary,
                        textAlign = TextAlign.Center,
                        maxLines = 8,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (secondsLeft != null) {
                    Text(
                        if (secondsLeft > 0) stringResource(R.string.countdown_label, Countdown.format(secondsLeft))
                        else stringResource(R.string.countdown_due),
                        style = t.caption.copy(fontSize = 13.sp),
                        color = c.textMuted,
                        textAlign = TextAlign.Center,
                    )
                }
                if (message != null) {
                    Text(
                        message,
                        style = t.body,
                        color = c.text,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    )
                }
            }
            Spacer(Modifier.size(24.dp))
            if (actionable) {
                Row(
                    Modifier.fillMaxWidth().widthIn(max = 420.dp).padding(horizontal = 8.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.Bottom,
                ) {
                    RoundAction(R.drawable.ph_arrow_up, labels.escalate, busy == AlertAction.ESCALATE, busy == null) { onAction(AlertAction.ESCALATE) }
                    AckSwipe(stringResource(R.string.alert_action_ack_swipe), busy == AlertAction.ACK, busy == null) { onAction(AlertAction.ACK) }
                    RoundAction(R.drawable.ph_clock, labels.snooze, busy == AlertAction.SNOOZE, busy == null) { onAction(AlertAction.SNOOZE) }
                }
            }
            DozorTextButton(stringResource(R.string.alert_open_incident), onClick = onOpenApp, modifier = Modifier.padding(top = 12.dp))
        }
    }
}

@Composable
private fun RoundAction(icon: Int, label: String, busy: Boolean, enabled: Boolean, onClick: () -> Unit) {
    val c = Dozor.colors
    Column(
        Modifier.clickable(enabled = enabled, role = Role.Button, onClickLabel = label, onClick = onClick),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(Modifier.size(64.dp).border(1.dp, c.outline, CircleShape), contentAlignment = Alignment.Center) {
            if (busy) {
                CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp, color = c.accent)
            } else {
                Icon(painterResource(icon), contentDescription = null, tint = c.text, modifier = Modifier.size(24.dp))
            }
        }
        Text(label, style = Dozor.type.caption.copy(fontSize = 12.sp), color = c.textSecondary)
    }
}

/**
 * "Беру · свайп вверх": taking the incident needs an upward swipe, so a phone in a pocket cannot take it. Screen readers get a
 * plain click action with the same label.
 */
@Composable
private fun AckSwipe(label: String, busy: Boolean, enabled: Boolean, onAck: () -> Unit) {
    val c = Dozor.colors
    val threshold = with(LocalDensity.current) { 72.dp.toPx() }
    var dragY by remember { mutableStateOf(0f) }
    val state = rememberDraggableState { delta -> dragY = (dragY + delta).coerceIn(-threshold * 1.5f, 0f) }
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Box(
            Modifier
                .offset { IntOffset(0, dragY.roundToInt()) }
                .size(84.dp)
                .clip(CircleShape)
                .background(c.navPill)
                .border(1.dp, c.accent, CircleShape)
                .draggable(
                    state = state,
                    orientation = Orientation.Vertical,
                    enabled = enabled,
                    onDragStopped = {
                        if (dragY <= -threshold) onAck()
                        dragY = 0f
                    },
                )
                .semantics(mergeDescendants = true) {
                    role = Role.Button
                    contentDescription = label
                    onClick(label) {
                        if (enabled) onAck()
                        enabled
                    }
                },
            contentAlignment = Alignment.Center,
        ) {
            if (busy) {
                CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 2.dp, color = c.onProblem)
            } else {
                Icon(painterResource(R.drawable.ph_check), contentDescription = null, tint = c.onProblem, modifier = Modifier.size(32.dp))
            }
        }
        Text(label, style = Dozor.type.caption.copy(fontSize = 12.sp), color = c.onProblem)
    }
}
