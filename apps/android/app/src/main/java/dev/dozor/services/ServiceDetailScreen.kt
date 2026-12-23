package dev.dozor.services

import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.draw.clip
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.dozor.R
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.company.CompanyRole
import dev.dozor.core.company.EnvScope
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorButton
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTextButton
import dev.dozor.core.design.ErrorNotice
import dev.dozor.core.design.Kicker
import dev.dozor.shell.generalMessageRes
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/** "10:41" in the zone of the phone. */
private fun clockTime(millis: Long): String =
    DateTimeFormatter.ofPattern("HH:mm").withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(millis))

/**
 * M4: one service. Header, its checks (target and p95 of the last 24 hours, a failing one outlined), "Проверить сейчас" and
 * "Тишина 1 ч" at the bottom, then its addresses per environment and its dependencies. [role] and [scope] are the person's in the
 * company of [vm]; they only hide what the server would refuse, the server decides again.
 */
@Composable
fun ServiceDetailScreen(
    item: ServiceItem?,
    all: List<ServiceItem>,
    environments: List<ServiceEnvironment>,
    vm: ServiceDetailViewModel?,
    role: CompanyRole,
    scope: EnvScope,
    clock: () -> Long,
) {
    val c = Dozor.colors
    if (item == null || vm == null) {
        Text(
            stringResource(R.string.service_gone),
            style = Dozor.type.body,
            color = c.textSecondary,
            modifier = Modifier.padding(top = DozorSpacing.s6),
        )
        return
    }
    val state by vm.state.collectAsState()
    LaunchedEffect(vm) { vm.load() }

    val byId = all.associateBy { it.id }
    val dependents = all.filter { other -> other.deps.any { it.dependsOnId == item.id } }
    Column(Modifier.fillMaxSize()) {
        Column(
            Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(top = DozorSpacing.s4, bottom = DozorSpacing.s6),
            verticalArrangement = Arrangement.spacedBy(DozorSpacing.s6),
        ) {
            Header(item, state)
            ChartCard(state, onRetry = { vm.chart(state.chart?.checkId) })
            ChecksSection(state, onRetry = vm::load, onChart = vm::chart)

            Section(stringResource(R.string.service_envs)) {
                if (item.envs.isEmpty()) Muted(stringResource(R.string.service_envs_none))
                item.envs.forEach { e ->
                    val name = environments.firstOrNull { it.id == e.envId }?.name ?: e.envId.take(8)
                    Row(Modifier.fillMaxWidth().heightIn(min = 44.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(name, style = Dozor.type.body, color = c.text)
                            Text(e.baseUrl ?: stringResource(R.string.service_no_address), style = Dozor.type.mono.copy(fontSize = 12.sp), color = c.textMuted, maxLines = 1)
                        }
                        if (!e.enabled) Text(stringResource(R.string.service_env_off), style = Dozor.type.caption, color = c.textMuted)
                    }
                }
            }

            Section(stringResource(R.string.service_deps)) {
                if (item.deps.isEmpty()) Muted(stringResource(R.string.service_deps_none))
                item.deps.forEach { d -> RelatedRow(byId[d.dependsOnId], d.dependsOnId, if (d.confirmed) null else stringResource(R.string.service_dep_unconfirmed)) }
            }

            if (dependents.isNotEmpty()) {
                Section(stringResource(R.string.service_dependents)) {
                    dependents.forEach { RelatedRow(it, it.id, null) }
                }
            }
        }
        if (state.loaded) Actions(item, state, vm, role, scope, clock)
    }
}

@Composable
private fun Header(item: ServiceItem, state: ServiceDetailState) {
    val c = Dozor.colors
    Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s3)) {
            HealthDot(item.health, 10.dp)
            Text(item.name, style = Dozor.type.title, color = c.text)
        }
        val parts = listOfNotNull(
            stringResource(item.health.labelRes()),
            if (state.loaded && state.checks.isNotEmpty()) {
                if (state.failing > 0) {
                    stringResource(R.string.service_checks_failing, state.failing, state.checks.size)
                } else {
                    stringResource(R.string.service_checks_all_ok, state.checks.size)
                }
            } else null,
        )
        Text(parts.joinToString(" \u00b7 "), style = Dozor.type.body, color = if (state.failing > 0) c.onProblem else item.health.textColor())
        val sub = listOfNotNull(
            ServiceTypes.label(item.type),
            item.ownerTeam?.let { stringResource(R.string.service_team, it) },
        ).joinToString(" \u00b7 ")
        Text(sub, style = Dozor.type.caption, color = c.textMuted)
    }
}

/**
 * T-398, M4 "Время ответа /api, 24 ч": 24 hourly bars of the charted check (p95 of the hour, else its average; a failing hour in the
 * accent), then "p95 140 мс" (the check's own 24 h p95, `stats.p95_ms`) and "аптайм 99,93%" (passed of counted results in the
 * window, rounded down). Hidden while there is no check to chart.
 */
@Composable
private fun ChartCard(state: ServiceDetailState, onRetry: () -> Unit) {
    val c = Dozor.colors
    val chart = state.chart ?: return
    val check = state.checks.firstOrNull { it.id == chart.checkId } ?: return
    val lang = stringResource(R.string.lang_code)
    val label = check.target.ifEmpty { ServiceTypes.label(check.kind) }
    Column(
        Modifier.fillMaxWidth().background(c.surface, Dozor.shapes.md).padding(DozorSpacing.s4),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3),
    ) {
        Text(stringResource(R.string.service_chart_title, label), style = Dozor.type.caption.copy(fontSize = 11.sp), color = c.textMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        val buckets = chart.buckets
        when {
            buckets == null && chart.error == null ->
                CircularProgressIndicator(color = c.accent, strokeWidth = 2.dp, modifier = Modifier.padding(DozorSpacing.s2).size(22.dp))
            buckets == null -> Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2)) {
                Text(stringResource(R.string.service_chart_failed), style = Dozor.type.caption, color = c.onProblem)
                DozorTextButton(stringResource(R.string.incidents_retry), onClick = onRetry)
            }
            else -> {
                val bars = ChartBars.bars(buckets, chart.window, ChartBars::hourLatency, failFull = false)
                val failing = bars.count { it.kind == BarKind.FAIL }
                if (bars.all { it.kind == BarKind.NONE }) {
                    Text(stringResource(R.string.service_chart_no_data), style = Dozor.type.caption, color = c.textSecondary)
                } else {
                    val hours = pluralStringResource(R.plurals.service_chart_hours, bars.size, bars.size)
                    BarChart(bars, 60.dp, stringResource(R.string.service_chart_description, hours, failing))
                }
                if (chart.error != null) Text(stringResource(R.string.service_chart_failed), style = Dozor.type.caption, color = c.onProblem)
                val uptime = ChartBars.uptimeBasisPoints(buckets, chart.window)
                Row(Modifier.fillMaxWidth()) {
                    Text(
                        if (check.p95Ms != null) stringResource(R.string.service_chart_p95, check.p95Ms) else stringResource(R.string.service_chart_p95_none),
                        style = Dozor.type.caption.copy(fontSize = 11.sp),
                        color = c.textMuted,
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        if (uptime != null) stringResource(R.string.service_chart_uptime, ChartBars.percent(uptime, lang)) else stringResource(R.string.service_chart_uptime_none),
                        style = Dozor.type.caption.copy(fontSize = 11.sp),
                        color = c.textMuted,
                    )
                }
            }
        }
        if (state.checks.size > 1) Text(stringResource(R.string.service_chart_hint), style = Dozor.type.caption.copy(fontSize = 11.sp), color = c.textMuted)
    }
}

@Composable
private fun ChecksSection(state: ServiceDetailState, onRetry: () -> Unit, onChart: (String) -> Unit) {
    val c = Dozor.colors
    Section(stringResource(R.string.service_checks)) {
        when {
            !state.loaded && state.error == null ->
                CircularProgressIndicator(color = c.accent, strokeWidth = 2.dp, modifier = Modifier.padding(DozorSpacing.s2).size(22.dp))
            state.error != null && state.checks.isEmpty() -> Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3)) {
                ErrorNotice(stringResource((state.error ?: ApiErrorCode.UNKNOWN).generalMessageRes()))
                DozorButton(stringResource(R.string.incidents_retry), onClick = onRetry, busy = state.loading)
            }
            state.checks.isEmpty() -> Muted(stringResource(R.string.service_checks_empty))
            else -> Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3)) {
                if (state.error != null) {
                    Text(stringResource(R.string.services_refresh_failed), style = Dozor.type.caption, color = c.onProblem)
                }
                state.checks.forEach { check ->
                    CheckRow(check, charted = check.id == state.chart?.checkId, onClick = { onChart(check.id) })
                }
            }
        }
    }
}

@Composable
private fun checkValue(check: ServiceCheck): String = when {
    check.state == CheckState.DOWN -> stringResource(R.string.check_value_down)
    check.p95Ms != null -> stringResource(R.string.check_value_ms, check.p95Ms)
    check.state == CheckState.UP -> stringResource(R.string.check_value_up)
    else -> stringResource(R.string.check_value_none)
}

@Composable
private fun CheckRow(check: ServiceCheck, charted: Boolean, onClick: () -> Unit) {
    val c = Dozor.colors
    val down = check.state == CheckState.DOWN
    val label = check.target.ifEmpty { ServiceTypes.label(check.kind) }
    val value = checkValue(check)
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 44.dp)
            .clip(Dozor.shapes.md)
            .background(c.surface, Dozor.shapes.md)
            .border(1.dp, if (down) c.accent else if (charted) c.outline else Color.Transparent, Dozor.shapes.md)
            .selectable(selected = charted, onClick = onClick, role = Role.Tab)
            .semantics(mergeDescendants = true) { contentDescription = "$label, $value" }
            .padding(DozorSpacing.s4),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
    ) {
        Text(
            label,
            style = Dozor.type.mono.copy(fontSize = 12.sp),
            color = c.text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Text(value, style = Dozor.type.caption.copy(fontSize = 12.sp), color = if (down) c.onProblem else c.textSecondary)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Actions(
    item: ServiceItem,
    state: ServiceDetailState,
    vm: ServiceDetailViewModel,
    role: CompanyRole,
    scope: EnvScope,
    clock: () -> Long,
) {
    val c = Dozor.colors
    val runButton = RunButton.of(ServiceActionRules.runnable(role, scope, state.checks, item.envs.map { it.envId }))
    val maySilence = ServiceActionRules.maySilence(role, scope)
    val silencedUntil = state.silencedUntil?.takeIf { it > clock() }
    var confirmSilence by rememberSaveable { mutableStateOf(false) }
    var picking by rememberSaveable { mutableStateOf(false) }
    val silenceTitle = stringResource(R.string.service_silence_title)

    Column(
        Modifier.fillMaxWidth().padding(top = DozorSpacing.s3, bottom = DozorSpacing.s6),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3),
    ) {
        if (runButton != RunButton.Hidden || maySilence) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s4)) {
                if (runButton != RunButton.Hidden) {
                    ActionButton(
                        icon = R.drawable.ph_play,
                        text = stringResource(if (state.running == ServiceAction.RUN) R.string.service_running else R.string.service_run),
                        busy = state.running == ServiceAction.RUN,
                        enabled = state.running == null,
                        modifier = Modifier.weight(1f),
                    ) {
                        when (runButton) {
                            is RunButton.Single -> vm.run(runButton.check)
                            is RunButton.Pick -> picking = true
                            RunButton.Hidden -> Unit
                        }
                    }
                }
                if (maySilence) {
                    ActionButton(
                        icon = R.drawable.ph_bell_slash,
                        text = stringResource(R.string.service_silence),
                        busy = state.running == ServiceAction.SILENCE,
                        enabled = state.running == null && silencedUntil == null,
                        modifier = Modifier.weight(1f),
                    ) { confirmSilence = true }
                }
            }
        } else {
            Text(stringResource(R.string.service_actions_unavailable), style = Dozor.type.caption, color = c.textMuted)
        }
        if (silencedUntil != null) {
            Text(stringResource(R.string.service_silenced_until, clockTime(silencedUntil)), style = Dozor.type.caption, color = c.textSecondary)
        }
        ResultLine(state.result)
    }

    if (confirmSilence) {
        // A retry resends the frozen window: the dialog names its end, not a new hour from now.
        val until = vm.proposedSilenceEnd()
        AlertDialog(
            onDismissRequest = { confirmSilence = false },
            containerColor = c.surface,
            titleContentColor = c.text,
            textContentColor = c.textSecondary,
            title = { Text(stringResource(R.string.service_silence_confirm_title, item.name), style = Dozor.type.section) },
            text = { Text(stringResource(R.string.service_silence_confirm_message, clockTime(until)), style = Dozor.type.body) },
            confirmButton = {
                DozorTextButton(stringResource(R.string.service_silence_confirm_action), onClick = {
                    confirmSilence = false
                    vm.silence(silenceTitle)
                })
            },
            dismissButton = { DozorTextButton(stringResource(R.string.service_cancel), onClick = { confirmSilence = false }) },
        )
    }

    if (picking && runButton is RunButton.Pick) {
        ModalBottomSheet(onDismissRequest = { picking = false }, containerColor = c.surface, contentColor = c.text, shape = Dozor.shapes.lg) {
            Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).navigationBarsPadding()
                    .padding(horizontal = DozorSpacing.s8, vertical = DozorSpacing.s6),
                verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3),
            ) {
                Text(stringResource(R.string.service_run_pick_title), style = Dozor.type.section, color = c.text)
                Text(stringResource(R.string.service_run_pick_hint), style = Dozor.type.caption, color = c.textMuted)
                runButton.checks.forEach { check ->
                    val label = check.target.ifEmpty { ServiceTypes.label(check.kind) }
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(min = DozorSpacing.minTouch)
                            .clickable(role = Role.Button) {
                                picking = false
                                vm.run(check)
                            }
                            .padding(vertical = DozorSpacing.s3),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
                    ) {
                        Icon(painterResource(R.drawable.ph_play), contentDescription = null, tint = c.textSecondary, modifier = Modifier.size(18.dp))
                        Text(label, style = Dozor.type.mono.copy(fontSize = 13.sp), color = c.text, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                        Text(ServiceTypes.label(check.kind), style = Dozor.type.caption, color = c.textMuted)
                    }
                }
                DozorTextButton(stringResource(R.string.service_cancel), onClick = { picking = false })
            }
        }
    }
}

@Composable
private fun ResultLine(result: ActionResult?) {
    val c = Dozor.colors
    val (text, problem) = when (result) {
        null, is ActionResult.Silenced -> return // the "silenced until" line says it
        is ActionResult.RunSent -> {
            val sent = result.report.sent
            val asked = result.report.asked
            if (sent != null && asked != null && sent < asked) {
                stringResource(R.string.service_run_sent_partial, sent, asked, result.target) to false
            } else {
                stringResource(R.string.service_run_sent, result.target) to false
            }
        }
        is ActionResult.Refused -> stringResource(
            when {
                result.action == ServiceAction.RUN && result.code == ApiErrorCode.INVALID_STATE -> R.string.service_run_refused_state
                result.action == ServiceAction.RUN && result.code == ApiErrorCode.RATE_LIMITED -> R.string.service_run_refused_rate
                // The API shows a limited member only the environments in scope, so the app cannot tell beforehand (see the README).
                result.action == ServiceAction.RUN && result.code == ApiErrorCode.ENV_SCOPE_DENIED -> R.string.service_run_refused_scope
                else -> result.code.generalMessageRes()
            },
        ) to true
        is ActionResult.MaybeApplied -> stringResource(
            if (result.action == ServiceAction.RUN) R.string.service_run_maybe else R.string.service_silence_maybe,
        ) to false
    }
    Text(
        text,
        style = Dozor.type.caption,
        color = if (problem) c.onProblem else c.textSecondary,
        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
    )
}

/** The secondary button of the mockup: a neutral outline, an icon and a label, 48dp high. */
@Composable
private fun ActionButton(
    @DrawableRes icon: Int,
    text: String,
    busy: Boolean,
    enabled: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val c = Dozor.colors
    OutlinedButton(
        onClick = onClick,
        enabled = enabled && !busy,
        modifier = modifier.heightIn(min = DozorSpacing.minTouch),
        shape = Dozor.shapes.md,
        border = BorderStroke(1.dp, c.outline),
        colors = ButtonDefaults.outlinedButtonColors(contentColor = c.text, disabledContentColor = c.textMuted),
    ) {
        if (busy) {
            CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = c.accent)
        } else {
            Icon(painterResource(icon), contentDescription = null, modifier = Modifier.size(18.dp))
        }
        Text(text, style = Dozor.type.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(start = DozorSpacing.s3))
    }
}

@Composable
private fun Section(title: String, content: @Composable () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s1)) {
        Kicker(title)
        content()
    }
}

@Composable
private fun Muted(text: String) {
    Text(text, style = Dozor.type.body, color = Dozor.colors.textMuted)
}

@Composable
private fun RelatedRow(other: ServiceItem?, fallbackId: String, note: String?) {
    val c = Dozor.colors
    Row(
        Modifier.fillMaxWidth().heightIn(min = 44.dp),
        horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        HealthDot(other?.health ?: ServiceHealth.NO_DATA)
        Text(other?.name ?: fallbackId.take(8), style = Dozor.type.body, color = c.text, modifier = Modifier.weight(1f), maxLines = 1)
        if (note != null) Text(note, style = Dozor.type.caption, color = c.textMuted)
    }
}
