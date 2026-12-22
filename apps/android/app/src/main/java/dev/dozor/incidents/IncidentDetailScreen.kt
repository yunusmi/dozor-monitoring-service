package dev.dozor.incidents

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.dozor.R
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorButton
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTextButton
import dev.dozor.core.design.DozorTextField
import dev.dozor.core.design.ErrorNotice
import dev.dozor.core.design.Kicker
import dev.dozor.core.offline.OfflineStatus
import dev.dozor.core.offline.StaleBanner
import kotlinx.coroutines.delay

private const val AUTO_REFRESH_MILLIS = 15_000L
private const val NOTE_MAX = 4000

private enum class SheetPage { MENU, SNOOZE, NOTE, RESOLVE }

/**
 * D4: tags, title, the escalation countdown, the timeline, and the actions in a bottom sheet.
 * System Back closes the sheet first (its own handler), then the screen ([onBack]).
 */
@Composable
fun IncidentDetailScreen(
    vm: IncidentDetailViewModel,
    me: String,
    clock: () -> Long,
    onBack: () -> Unit,
) {
    val state by vm.state.collectAsState()
    val queued by vm.queued.collectAsState()
    var sheetOpen by rememberSaveable { mutableStateOf(false) }
    BackHandler(enabled = !sheetOpen, onBack = onBack)
    LaunchedEffect(Unit) {
        vm.ensureLoaded()
        while (true) {
            delay(AUTO_REFRESH_MILLIS)
            vm.load(silent = true)
        }
    }

    val detail = state.detail
    Column(Modifier.fillMaxSize()) {
        when {
            detail == null && state.loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(color = Dozor.colors.accent, strokeWidth = 2.dp, modifier = Modifier.size(28.dp))
            }
            detail == null -> Column(
                Modifier.fillMaxWidth().padding(top = DozorSpacing.s6),
                verticalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
            ) {
                ErrorNotice(stringResource((state.error ?: ApiErrorCode.UNKNOWN).incidentMessageRes()))
                DozorButton(stringResource(R.string.incidents_retry), onClick = { vm.load(silent = false) })
            }
            else -> {
                // T-397: an incident that is not this moment's answer says so, with the time of what is shown.
                val stale = OfflineStatus.of(state.error, state.dataAtMillis, fromCache = state.partial)
                val shownAt = state.dataAtMillis
                if (stale != null && shownAt != null) {
                    StaleBanner(stale, shownAt, clock, onRetry = { vm.load(silent = false) }, Modifier.padding(top = DozorSpacing.s3))
                }
                if (state.partial) {
                    Text(
                        stringResource(R.string.offline_detail_partial),
                        style = Dozor.type.caption,
                        color = Dozor.colors.textSecondary,
                        modifier = Modifier.padding(top = DozorSpacing.s2, start = DozorSpacing.s3),
                    )
                }
                DetailBody(
                    detail = detail,
                    me = me,
                    clock = clock,
                    state = state,
                    waiting = queued.filter { it.incidentId == detail.incident.id },
                    onOpenActions = { sheetOpen = true },
                    onDismissNotice = vm::dismissNotice,
                )
            }
        }
    }

    val shown = detail
    if (sheetOpen && shown != null) {
        ActionsSheet(
            incident = shown.incident,
            busy = state.busy,
            noteDraft = state.noteDraft,
            onNoteDraftChange = vm::setNoteDraft,
            onDismiss = { sheetOpen = false },
            onAct = { kind, minutes, text ->
                sheetOpen = false
                vm.act(kind, minutes, text)
            },
        )
    }
}

@Composable
private fun DetailBody(
    detail: IncidentDetail,
    me: String,
    clock: () -> Long,
    state: IncidentDetailState,
    waiting: List<dev.dozor.incidents.queue.QueuedAction>,
    onOpenActions: () -> Unit,
    onDismissNotice: () -> Unit,
) {
    val c = Dozor.colors
    val incident = detail.incident
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(top = DozorSpacing.s3, bottom = DozorSpacing.s8),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s6),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s2)) {
            Tag(stringResource(if (incident.severity == Severity.CRITICAL) R.string.severity_critical else R.string.severity_warning), outline = true)
            if (incident.status == IncidentStatus.ACKNOWLEDGED && incident.ackedBy != null && incident.ackedBy == me) {
                Tag(stringResource(R.string.tag_you_lead), outline = false)
            } else {
                Tag(
                    stringResource(
                        when (incident.status) {
                            IncidentStatus.TRIGGERED -> R.string.state_untaken
                            IncidentStatus.ACKNOWLEDGED -> R.string.state_taken
                            IncidentStatus.RESOLVED -> R.string.state_resolved
                        },
                    ),
                    outline = false,
                )
            }
            if (incident.manual) Tag(stringResource(R.string.tag_manual), outline = false)
        }
        Text(
            incident.title.ifEmpty { stringResource(R.string.incident_number, incident.number) },
            style = Dozor.type.title.copy(fontSize = 24.sp, lineHeight = 29.sp),
            color = c.text,
        )

        if (Countdown.applies(incident)) {
            CountdownCard(incident.escalateAtMillis ?: 0L, clock)
        } else if (incident.escalated && incident.isOpen) {
            Text(stringResource(R.string.detail_escalated), style = Dozor.type.body, color = c.textSecondary)
        }

        state.notice?.let { NoticeBlock(it, state.noteDraft, onDismissNotice) }
        waiting.forEach {
            Text(
                stringResource(R.string.queued_for_incident, stringResource(it.kind.labelRes())),
                style = Dozor.type.caption,
                color = c.onProblem,
            )
        }
        // A failed reload is said by the stale banner above (T-397), with the time of what is shown.

        DozorButton(stringResource(R.string.detail_actions), onClick = onOpenActions, busy = state.busy)

        Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s4)) {
            Kicker(stringResource(R.string.timeline_title))
            // The row of the list standing in offline has no timeline yet; the note above says it loads later.
            if (detail.timeline.isEmpty() && !state.partial) {
                Text(stringResource(R.string.timeline_empty), style = Dozor.type.body, color = c.textSecondary)
            }
            detail.timeline.forEach { TimelineRow(it) }
        }
    }
}

@Composable
private fun Tag(text: String, outline: Boolean) {
    val c = Dozor.colors
    Box(
        Modifier
            .border(1.dp, if (outline) c.accent else c.outline, Dozor.shapes.sm)
            .padding(horizontal = DozorSpacing.s3, vertical = DozorSpacing.s1),
    ) {
        Text(text, style = Dozor.type.caption, color = if (outline) c.onProblem else c.textSecondary)
    }
}

/** Counts down to `escalate_at`. At zero it says the escalation is happening (the server decides, not the clock of this phone). */
@Composable
private fun CountdownCard(escalateAtMillis: Long, clock: () -> Long) {
    val c = Dozor.colors
    val seconds by remember(escalateAtMillis, clock) { Countdown.flowOf(escalateAtMillis, clock) }
        .collectAsState(initial = Countdown.secondsLeft(escalateAtMillis, clock()))
    val left = seconds ?: return
    val text = if (left > 0) stringResource(R.string.countdown_label, Countdown.format(left)) else stringResource(R.string.countdown_due)
    Box(
        Modifier
            .fillMaxWidth()
            .border(1.dp, c.accent, Dozor.shapes.md)
            .padding(DozorSpacing.s6),
    ) {
        // The text changes every second: not a live region, or a screen reader would read it out all the time.
        Text(text, style = Dozor.type.section, color = c.onProblem)
    }
}

@Composable
private fun NoticeBlock(notice: ActionNotice, noteDraft: String, onDismiss: () -> Unit) {
    val c = Dozor.colors
    val kindLabel = stringResource(notice.kind.labelRes())
    if (notice is ActionNotice.Sent) {
        LaunchedEffect(notice) {
            delay(4000)
            onDismiss()
        }
    }
    val text = when (notice) {
        is ActionNotice.Sent -> stringResource(R.string.notice_sent, kindLabel)
        is ActionNotice.Queued -> stringResource(R.string.notice_queued, kindLabel)
        is ActionNotice.NotSaved -> stringResource(R.string.notice_not_saved, kindLabel)
        is ActionNotice.Rejected -> stringResource(R.string.notice_rejected, stringResource(notice.code.incidentMessageRes()))
    }
    Column(
        Modifier
            .fillMaxWidth()
            .border(1.dp, if (notice is ActionNotice.Sent) c.outline else c.accent, Dozor.shapes.md)
            .semantics { liveRegion = LiveRegionMode.Polite }
            .padding(DozorSpacing.s4),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s1),
    ) {
        Text(text, style = Dozor.type.body, color = if (notice is ActionNotice.Sent) c.textSecondary else c.onProblem)
        // A note that did not go out (refused, not saved, session over) is shown so it can be copied; it is also still in the sheet.
        if (notice.kind == IncidentAction.NOTE && notice !is ActionNotice.Sent && notice !is ActionNotice.Queued && noteDraft.isNotBlank()) {
            Text(stringResource(R.string.notice_note_kept), style = Dozor.type.caption, color = c.textMuted)
            SelectionContainer {
                Text(noteDraft, style = Dozor.type.body, color = c.text)
            }
        }
        DozorTextButton(stringResource(R.string.rejected_ok), onClick = onDismiss)
    }
}

@Composable
private fun TimelineRow(entry: TimelineEntry) {
    val c = Dozor.colors
    Row(horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s4)) {
        Text(clockText(entry.atMillis), style = Dozor.type.caption, color = c.textMuted, modifier = Modifier.width(44.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(DozorSpacing.s1)) {
            Text(stringResource(entry.kind.labelRes()), style = Dozor.type.body, color = c.text)
            if (entry.kind == TimelineKind.NOTE && !entry.noteText.isNullOrEmpty()) {
                Text(entry.noteText, style = Dozor.type.body, color = c.textSecondary)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ActionsSheet(
    incident: Incident,
    busy: Boolean,
    noteDraft: String,
    onNoteDraftChange: (String) -> Unit,
    onDismiss: () -> Unit,
    onAct: (IncidentAction, Int?, String?) -> Unit,
) {
    val c = Dozor.colors
    var pageName by rememberSaveable { mutableStateOf(SheetPage.MENU.name) }
    val page = SheetPage.valueOf(pageName)

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = c.surface,
        contentColor = c.text,
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(start = DozorSpacing.s6, end = DozorSpacing.s6, bottom = DozorSpacing.s8),
            verticalArrangement = Arrangement.spacedBy(DozorSpacing.s1),
        ) {
            // Back inside the sheet steps back to its menu first; on the menu the sheet's own Back closes it.
            // (Registered inside the sheet's window; if that window does not route it, Back simply closes the sheet.)
            BackHandler(enabled = page != SheetPage.MENU) { pageName = SheetPage.MENU.name }
            when (page) {
                SheetPage.MENU -> {
                    IncidentRules.available(incident).forEach { action ->
                        when (action) {
                            IncidentAction.ACK -> SheetItem(R.drawable.ph_check_circle, R.string.action_ack, null, !busy) {
                                onAct(IncidentAction.ACK, null, null)
                            }
                            IncidentAction.ESCALATE -> SheetItem(R.drawable.ph_arrow_up, R.string.action_escalate, R.string.action_escalate_hint, !busy) {
                                onAct(IncidentAction.ESCALATE, null, null)
                            }
                            IncidentAction.SNOOZE -> SheetItem(R.drawable.ph_clock, R.string.action_snooze, R.string.action_snooze_hint, !busy) {
                                pageName = SheetPage.SNOOZE.name
                            }
                            IncidentAction.NOTE -> SheetItem(R.drawable.ph_chat_text, R.string.action_note, null, !busy) {
                                pageName = SheetPage.NOTE.name
                            }
                            IncidentAction.RESOLVE -> SheetItem(R.drawable.ph_check_circle, R.string.action_resolve, null, !busy) {
                                pageName = SheetPage.RESOLVE.name
                            }
                        }
                    }
                }
                SheetPage.SNOOZE -> {
                    Text(stringResource(R.string.snooze_title), style = Dozor.type.section, color = c.text, modifier = Modifier.padding(vertical = DozorSpacing.s3))
                    IncidentRules.snoozeChoices.forEach { minutes ->
                        val label = if (minutes < 60) stringResource(R.string.snooze_minutes, minutes) else stringResource(R.string.snooze_hours, minutes / 60)
                        SheetText(label) { onAct(IncidentAction.SNOOZE, minutes, null) }
                    }
                }
                SheetPage.NOTE -> {
                    val text = noteDraft
                    Text(stringResource(R.string.note_title), style = Dozor.type.section, color = c.text, modifier = Modifier.padding(vertical = DozorSpacing.s3))
                    DozorTextField(
                        value = text,
                        onValueChange = { if (it.length <= NOTE_MAX) onNoteDraftChange(it) },
                        label = stringResource(R.string.note_label),
                        singleLine = false,
                    )
                    DozorButton(
                        stringResource(R.string.note_send),
                        onClick = { onAct(IncidentAction.NOTE, null, text) },
                        enabled = text.isNotBlank() && !busy,
                        modifier = Modifier.padding(top = DozorSpacing.s4),
                    )
                }
                SheetPage.RESOLVE -> {
                    Text(stringResource(R.string.resolve_title), style = Dozor.type.section, color = c.text, modifier = Modifier.padding(vertical = DozorSpacing.s3))
                    Text(stringResource(R.string.resolve_body), style = Dozor.type.body, color = c.textSecondary)
                    DozorButton(
                        stringResource(R.string.resolve_confirm),
                        onClick = { onAct(IncidentAction.RESOLVE, null, null) },
                        enabled = !busy,
                        modifier = Modifier.padding(top = DozorSpacing.s4),
                    )
                    DozorTextButton(stringResource(R.string.cancel), onClick = { pageName = SheetPage.MENU.name })
                }
            }
        }
    }
}

/** One 52dp row of the sheet: icon, label, an optional hint line (the Q-40 wording for escalate and snooze). */
@Composable
private fun SheetItem(iconRes: Int, labelRes: Int, hintRes: Int?, enabled: Boolean, onClick: () -> Unit) {
    val c = Dozor.colors
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = DozorSpacing.s3, vertical = DozorSpacing.s3),
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(iconRes), contentDescription = null, tint = if (enabled) c.text else c.textMuted, modifier = Modifier.size(22.dp))
        Column(Modifier.weight(1f)) {
            Text(stringResource(labelRes), style = Dozor.type.body.copy(fontSize = 15.sp), color = if (enabled) c.text else c.textMuted)
            if (hintRes != null) Text(stringResource(hintRes), style = Dozor.type.caption, color = c.textMuted)
        }
    }
}

@Composable
private fun SheetText(label: String, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = DozorSpacing.s3),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, style = Dozor.type.body.copy(fontSize = 15.sp), color = Dozor.colors.text)
    }
}
