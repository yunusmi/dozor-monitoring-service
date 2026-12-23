package dev.dozor.oncall

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.provider.CalendarContract
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import dev.dozor.R
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorButton
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTextButton
import dev.dozor.core.design.ErrorNotice
import dev.dozor.core.design.Kicker
import dev.dozor.core.offline.OfflineStatus
import dev.dozor.core.offline.StaleBanner
import dev.dozor.incidents.rememberNow
import dev.dozor.shell.generalMessageRes
import kotlinx.coroutines.delay

private const val AUTO_REFRESH_MILLIS = 60_000L
private const val UPCOMING_LIMIT = 6
private const val SWAP_CHOICES = 5

/** Display name of a person: the viewer is "You", others come from the directory, else a short id. */
@Composable
internal fun personName(userId: String?, me: String, names: Map<String, String>): String = when {
    userId == null -> stringResource(R.string.oncall_nobody)
    userId == me -> stringResource(R.string.oncall_you)
    else -> names[userId] ?: stringResource(R.string.oncall_member, userId.take(4))
}

/** Who is on call now, my shift, what comes next. Times in the zone of the schedule, and in the viewer's zone when that differs. */
@Composable
fun OnCallScreen(vm: OnCallViewModel, me: String, viewerZoneId: String, clock: () -> Long) {
    val state by vm.state.collectAsState()
    val now = rememberNow(clock)
    LaunchedEffect(Unit) { vm.refresh(silent = vm.state.value.loaded) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(AUTO_REFRESH_MILLIS)
            vm.refresh(silent = true)
        }
    }
    var swapOpen by rememberSaveable { mutableStateOf(false) }

    val schedule = state.schedule
    when {
        state.loading && !state.loaded -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            CircularProgressIndicator(color = Dozor.colors.accent, strokeWidth = 2.dp, modifier = Modifier.size(28.dp))
        }
        // Also after a failed switch to another schedule: never show the old or an empty duty as "nobody on call".
        state.error != null && !state.loaded -> Column(
            Modifier.fillMaxWidth().padding(top = DozorSpacing.s6),
            verticalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
        ) {
            ErrorNotice(stringResource((state.error ?: ApiErrorCode.UNKNOWN).generalMessageRes()))
            DozorButton(stringResource(R.string.incidents_retry), onClick = { vm.refresh() })
        }
        schedule == null -> Text(
            stringResource(R.string.oncall_empty),
            style = Dozor.type.body,
            color = Dozor.colors.textSecondary,
            modifier = Modifier.padding(top = DozorSpacing.s6, start = DozorSpacing.s3),
        )
        else -> OnCallBody(vm, state, schedule, me, viewerZoneId, now) { swapOpen = true }
    }

    if (swapOpen && schedule != null) {
        SwapSheet(
            schedule = schedule,
            shifts = OnCallLogic.mineUpcoming(state.shifts, me, now, SWAP_CHOICES).filter { OnCallLogic.canSwap(it, now) },
            me = me,
            names = state.names,
            viewerZoneId = viewerZoneId,
            busy = state.swapBusy,
            notice = state.swapNotice,
            onSend = vm::requestSwap,
            onDismiss = {
                swapOpen = false
                vm.dismissSwapNotice()
            },
        )
    }
}

@Composable
private fun OnCallBody(
    vm: OnCallViewModel,
    state: OnCallState,
    schedule: Schedule,
    me: String,
    viewerZoneId: String,
    now: Long,
    onSwap: () -> Unit,
) {
    val c = Dozor.colors
    val lang = stringResource(R.string.lang_code)
    val scheduleZone = OnCallTime.zone(schedule.zoneId)
    val viewerZone = OnCallTime.zone(viewerZoneId)
    val primary = OnCallLogic.current(state.shifts, LayerKind.PRIMARY, now)
    val secondary = OnCallLogic.currentSecondary(state.shifts, now)
    val mine = OnCallLogic.mineCurrentOrNext(state.shifts, me, now)

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(top = DozorSpacing.s4, bottom = DozorSpacing.s8),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s6),
    ) {
        // T-397: data that is not this run's fresh answer says so, with its time.
        val stale = OfflineStatus.of(state.error, state.dataAtMillis, state.fromCache)
        val shownAt = state.dataAtMillis
        if (stale != null && shownAt != null) StaleBanner(stale, shownAt, { now }, onRetry = { vm.refresh() })
        if (state.schedules.size > 1) SchedulePills(state.schedules, state.scheduleId, vm::selectSchedule)

        Card {
            Kicker(stringResource(R.string.oncall_now))
            Text(schedule.name, style = Dozor.type.section, color = c.text)
            ShiftLine(R.string.oncall_primary, primary, me, state.names, scheduleZone, viewerZone, lang)
            if (secondary != null) ShiftLine(R.string.oncall_secondary, secondary, me, state.names, scheduleZone, viewerZone, lang)
            // Q-40: when nobody is on call the company administrators are alerted; say so instead of leaving a blank.
            if (primary == null || primary.userId == null) {
                Text(
                    stringResource(if (primary?.nobody == NobodyReason.ALL_ON_VACATION) R.string.oncall_nobody_vacation else R.string.oncall_nobody_admins),
                    style = Dozor.type.caption,
                    color = c.onProblem,
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                )
            }
        }

        Card {
            Kicker(stringResource(R.string.oncall_mine))
            when {
                mine == null -> Text(stringResource(R.string.oncall_mine_none), style = Dozor.type.body, color = c.textSecondary)
                mine.contains(now) -> {
                    Text(stringResource(R.string.oncall_mine_now), style = Dozor.type.bodyMedium, color = c.text)
                    TimeLines(R.string.oncall_until, mine.endMillis, scheduleZone, viewerZone, lang)
                }
                else -> {
                    Text(stringResource(R.string.oncall_mine_next), style = Dozor.type.bodyMedium, color = c.text)
                    TimeLines(R.string.oncall_from, mine.startMillis, scheduleZone, viewerZone, lang)
                    TimeLines(R.string.oncall_until, mine.endMillis, scheduleZone, viewerZone, lang)
                }
            }
            if (mine != null) {
                // B3: "Поменяться" and "В календарь" side by side.
                val context = LocalContext.current
                val texts = CalendarTexts.of(lang)
                var noApp by rememberSaveable(mine.startMillis) { mutableStateOf(false) }
                val event = CalendarExport.eventOf(mine, schedule, texts)
                Row(horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s3), verticalAlignment = Alignment.CenterVertically) {
                    DozorTextButton(stringResource(R.string.oncall_swap), onClick = onSwap)
                    if (event != null) {
                        TextButton(
                            onClick = { noApp = !openCalendar(context, event, texts, now) },
                            modifier = Modifier.heightIn(min = DozorSpacing.minTouch),
                            colors = ButtonDefaults.textButtonColors(contentColor = c.link),
                        ) {
                            Icon(PhCalendarPlus, contentDescription = null, modifier = Modifier.size(18.dp))
                            Text(texts.button, style = Dozor.type.bodyMedium, modifier = Modifier.padding(start = DozorSpacing.s2))
                        }
                    }
                }
                if (noApp) {
                    Text(texts.noApp, style = Dozor.type.caption, color = c.onProblem, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                }
            }
        }

        for (layer in LayerKind.entries) {
            val next = OnCallLogic.upcoming(state.shifts, layer, now, UPCOMING_LIMIT)
            if (next.isEmpty()) continue
            Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s1)) {
                Kicker(stringResource(if (layer == LayerKind.PRIMARY) R.string.oncall_next_primary else R.string.oncall_next_secondary))
                next.forEach { shift -> UpcomingRow(shift, me, state.names, scheduleZone, viewerZone, lang) }
            }
        }

        Text(
            stringResource(R.string.oncall_zones, schedule.zoneId, viewerZoneId),
            style = Dozor.type.caption,
            color = c.textMuted,
        )
    }
}

/**
 * T-398: hands [event] to the calendar app (`ACTION_INSERT`, the person saves it there); without one, shares it as iCalendar text.
 * False when nothing on the phone takes either.
 */
private fun openCalendar(context: Context, event: CalendarEvent, texts: CalendarTexts, now: Long): Boolean {
    val insert = Intent(Intent.ACTION_INSERT)
        .setData(CalendarContract.Events.CONTENT_URI)
        .putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, event.beginMillis)
        .putExtra(CalendarContract.EXTRA_EVENT_END_TIME, event.endMillis)
        .putExtra(CalendarContract.EXTRA_EVENT_ALL_DAY, false)
        .putExtra(CalendarContract.Events.TITLE, event.title)
        .putExtra(CalendarContract.Events.DESCRIPTION, event.description)
        .putExtra(CalendarContract.Events.EVENT_TIMEZONE, event.timeZone)
        .putExtra(CalendarContract.Events.AVAILABILITY, CalendarContract.Events.AVAILABILITY_BUSY)
    try {
        context.startActivity(insert)
        return true
    } catch (e: ActivityNotFoundException) {
        // no calendar app: fall through to the share sheet
    }
    val share = Intent(Intent.ACTION_SEND)
        .setType("text/calendar")
        .putExtra(Intent.EXTRA_SUBJECT, event.title)
        .putExtra(Intent.EXTRA_TEXT, CalendarExport.ics(event, now))
    return try {
        context.startActivity(Intent.createChooser(share, texts.shareTitle))
        true
    } catch (e: ActivityNotFoundException) {
        false
    }
}

/** Phosphor 2.1 `calendar-plus` (regular), the path of the local `@phosphor-icons/react` 2.1.10 package. */
private val PhCalendarPlus: ImageVector by lazy {
    ImageVector.Builder("ph_calendar_plus", 24.dp, 24.dp, 256f, 256f)
        .addPath(
            pathData = addPathNodes(
                "M208,32H184V24a8,8,0,0,0-16,0v8H88V24a8,8,0,0,0-16,0v8H48A16,16,0,0,0,32,48V208a16,16,0,0,0,16,16H208a16,16,0,0,0,16-16V48" +
                    "A16,16,0,0,0,208,32ZM72,48v8a8,8,0,0,0,16,0V48h80v8a8,8,0,0,0,16,0V48h24V80H48V48ZM208,208H48V96H208V208Zm-48-56a8,8,0," +
                    "0,1-8,8H136v16a8,8,0,0,1-16,0V160H104a8,8,0,0,1,0-16h16V128a8,8,0,0,1,16,0v16h16A8,8,0,0,1,160,152Z",
            ),
            fill = SolidColor(Color.Black),
        )
        .build()
}

@Composable
private fun Card(content: @Composable () -> Unit) {
    Column(
        Modifier.fillMaxWidth().border(1.dp, Dozor.colors.outline, Dozor.shapes.md).padding(DozorSpacing.s6),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2),
    ) { content() }
}

@Composable
private fun SchedulePills(schedules: List<Schedule>, selected: String?, onSelect: (String) -> Unit) {
    val c = Dozor.colors
    Row(
        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).selectableGroup(),
        horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s3),
    ) {
        schedules.forEach { s ->
            val on = s.id == selected
            Box(
                Modifier
                    .heightIn(min = DozorSpacing.minTouch)
                    .clip(Dozor.shapes.md)
                    .background(if (on) c.navPill else Color.Transparent)
                    .border(1.dp, if (on) c.accent else c.outline, Dozor.shapes.md)
                    .selectable(selected = on, onClick = { onSelect(s.id) }, role = Role.RadioButton)
                    .padding(horizontal = DozorSpacing.s6),
                contentAlignment = Alignment.Center,
            ) {
                Text(s.name, style = Dozor.type.bodyMedium, color = if (on) c.onProblem else c.textSecondary, maxLines = 1)
            }
        }
    }
}

@Composable
private fun ShiftLine(
    label: Int,
    shift: Shift?,
    me: String,
    names: Map<String, String>,
    scheduleZone: java.time.ZoneId,
    viewerZone: java.time.ZoneId,
    lang: String,
) {
    val c = Dozor.colors
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(stringResource(label), style = Dozor.type.caption, color = c.textMuted)
        Text(personName(shift?.userId, me, names), style = Dozor.type.title, color = if (shift?.userId == null) c.textSecondary else c.text)
        if (shift != null) TimeLines(R.string.oncall_until, shift.endMillis, scheduleZone, viewerZone, lang)
    }
}

/** "until Fri 5 Dec, 10:00 (UTC+3)" and, when the viewer reads it differently, a second line in the viewer's zone. */
@Composable
private fun TimeLines(
    label: Int,
    millis: Long,
    scheduleZone: java.time.ZoneId,
    viewerZone: java.time.ZoneId,
    lang: String,
) {
    val c = Dozor.colors
    val d = OnCallTime.dual(millis, scheduleZone, viewerZone, lang)
    Column {
        Text(stringResource(label, d.schedule), style = Dozor.type.body, color = c.textSecondary)
        if (d.viewer != null) Text(stringResource(R.string.oncall_in_your_zone, d.viewer), style = Dozor.type.caption, color = c.textMuted)
    }
}

@Composable
private fun UpcomingRow(
    shift: Shift,
    me: String,
    names: Map<String, String>,
    scheduleZone: java.time.ZoneId,
    viewerZone: java.time.ZoneId,
    lang: String,
) {
    val c = Dozor.colors
    val start = OnCallTime.dual(shift.startMillis, scheduleZone, viewerZone, lang)
    Column(
        Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(vertical = DozorSpacing.s3),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(personName(shift.userId, me, names), style = Dozor.type.bodyMedium, color = if (shift.userId == me) c.onProblem else c.text)
        Text(stringResource(R.string.oncall_from, start.schedule), style = Dozor.type.caption, color = c.textSecondary)
        if (start.viewer != null) Text(stringResource(R.string.oncall_in_your_zone, start.viewer), style = Dozor.type.caption, color = c.textMuted)
    }
}

/** M6: pick one of my shifts and a colleague, send the request. Nothing is typed, so there is no draft to lose. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SwapSheet(
    schedule: Schedule,
    shifts: List<Shift>,
    me: String,
    names: Map<String, String>,
    viewerZoneId: String,
    busy: Boolean,
    notice: SwapNotice?,
    onSend: (Shift, String) -> Unit,
    onDismiss: () -> Unit,
) {
    val c = Dozor.colors
    val lang = stringResource(R.string.lang_code)
    val scheduleZone = OnCallTime.zone(schedule.zoneId)
    val viewerZone = OnCallTime.zone(viewerZoneId)
    val candidates = remember(schedule.memberIds, me) { OnCallLogic.swapCandidates(schedule.memberIds, me) }
    // The chosen shift is remembered by its start, not by its place in the list: the list changes when it is refreshed.
    var chosenStart by rememberSaveable { mutableStateOf<Long?>(null) }
    var toUser by rememberSaveable { mutableStateOf<String?>(null) }
    val chosen = shifts.firstOrNull { it.startMillis == chosenStart } ?: shifts.firstOrNull()

    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = c.surface, contentColor = c.text, shape = Dozor.shapes.lg) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).navigationBarsPadding()
                .padding(horizontal = DozorSpacing.s8, vertical = DozorSpacing.s6),
            verticalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
        ) {
            Text(stringResource(R.string.swap_title), style = Dozor.type.section, color = c.text)
            if (notice is SwapNotice.Sent) {
                Text(
                    stringResource(R.string.swap_sent),
                    style = Dozor.type.body,
                    color = c.text,
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                )
                DozorButton(stringResource(R.string.swap_done), onClick = onDismiss)
                return@Column
            }
            if (shifts.isEmpty() || candidates.isEmpty()) {
                Text(stringResource(if (shifts.isEmpty()) R.string.swap_no_shift else R.string.swap_no_colleague), style = Dozor.type.body, color = c.textSecondary)
                DozorTextButton(stringResource(R.string.cancel), onClick = onDismiss)
                return@Column
            }
            Kicker(stringResource(R.string.swap_which))
            Column(Modifier.selectableGroup()) {
                shifts.forEach { s ->
                    val from = OnCallTime.dual(s.startMillis, scheduleZone, viewerZone, lang)
                    val to = OnCallTime.dual(s.endMillis, scheduleZone, viewerZone, lang)
                    ChoiceRow(
                        title = from.schedule + " \u2014 " + to.schedule,
                        // Either end can read differently (a day or a clock change in between): show the line when one does.
                        sub = if (from.viewer != null || to.viewer != null) {
                            stringResource(R.string.oncall_in_your_zone, (from.viewer ?: from.schedule) + " — " + (to.viewer ?: to.schedule))
                        } else null,
                        selected = s.startMillis == chosen?.startMillis,
                        onClick = { chosenStart = s.startMillis },
                    )
                }
            }
            Kicker(stringResource(R.string.swap_to))
            Column(Modifier.selectableGroup()) {
                candidates.forEach { id ->
                    ChoiceRow(title = personName(id, me, names), sub = null, selected = toUser == id, onClick = { toUser = id })
                }
            }
            if (notice is SwapNotice.Failed) ErrorNotice(stringResource(notice.code.generalMessageRes()))
            val target = toUser
            DozorButton(
                stringResource(R.string.swap_send),
                onClick = { if (chosen != null && target != null) onSend(chosen, target) },
                enabled = !busy && chosen != null && target != null,
            )
            DozorTextButton(stringResource(R.string.cancel), onClick = onDismiss)
        }
    }
}

@Composable
private fun ChoiceRow(title: String, sub: String?, selected: Boolean, onClick: () -> Unit) {
    val c = Dozor.colors
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = DozorSpacing.minTouch)
            .selectable(selected = selected, onClick = onClick, role = Role.RadioButton)
            .padding(vertical = DozorSpacing.s2),
        horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier.size(18.dp).clip(androidx.compose.foundation.shape.CircleShape)
                .border(1.dp, if (selected) c.accent else c.outline, androidx.compose.foundation.shape.CircleShape)
                .padding(4.dp)
                .background(if (selected) c.accent else Color.Transparent, androidx.compose.foundation.shape.CircleShape),
        )
        Column(Modifier.weight(1f)) {
            Text(title, style = Dozor.type.body, color = c.text)
            if (sub != null) Text(sub, style = Dozor.type.caption, color = c.textMuted)
        }
    }
}
