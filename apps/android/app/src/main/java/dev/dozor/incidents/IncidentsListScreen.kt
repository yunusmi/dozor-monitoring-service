package dev.dozor.incidents

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.dozor.R
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorButton
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTextButton
import dev.dozor.core.design.ErrorNotice
import dev.dozor.core.offline.OfflineStatus
import dev.dozor.core.offline.StaleBanner
import dev.dozor.core.offline.StaleKind
import kotlinx.coroutines.delay

private const val AUTO_REFRESH_MILLIS = 30_000L

/** D3: chips, then the incidents as rounded cards (a critical open one has the accent outline), newest first. */
@Composable
fun IncidentsListScreen(
    vm: IncidentsListViewModel,
    me: String,
    clock: () -> Long,
    queuedCount: Int,
    onOpen: (Incident) -> Unit,
    /** T-404: the incident shown in the detail pane next to the list (tablets); null on phones. */
    selectedId: String? = null,
) {
    val state by vm.state.collectAsState()
    val now = rememberNow(clock)
    // Entering the screen (also after a sign-out and back in) loads the list; what is already shown stays until it arrives.
    LaunchedEffect(Unit) { vm.refresh(silent = vm.state.value.items.isNotEmpty()) }
    // The list is kept fresh while the screen is shown; a failed refresh keeps what is on screen.
    LaunchedEffect(state.filter) {
        while (true) {
            delay(AUTO_REFRESH_MILLIS)
            vm.refresh(silent = true)
        }
    }

    // T-397: data that is not this run's fresh answer (saved from an earlier run, or the last refresh failed) says so, with its time.
    val stale = OfflineStatus.of(state.error, state.dataAtMillis, state.fromCache)
    val shownAt = state.dataAtMillis

    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3)) {
        if (stale != null && shownAt != null) {
            StaleBanner(stale, shownAt, clock, onRetry = { vm.refresh() })
            if (stale == StaleKind.NO_CONNECTION) {
                Text(
                    stringResource(R.string.offline_queue_hint),
                    style = Dozor.type.caption,
                    color = Dozor.colors.textSecondary,
                    modifier = Modifier.padding(horizontal = DozorSpacing.s3),
                )
            }
        }
        FilterChips(state.filter, vm::setFilter)
        if (queuedCount > 0) {
            Text(
                stringResource(R.string.queued_banner, queuedCount),
                style = Dozor.type.caption,
                color = Dozor.colors.onProblem,
                modifier = Modifier.padding(horizontal = DozorSpacing.s3),
            )
        }
        when {
            state.loading && state.items.isEmpty() && shownAt == null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(color = Dozor.colors.accent, strokeWidth = 2.dp, modifier = Modifier.size(28.dp))
            }
            state.error != null && state.items.isEmpty() && shownAt == null -> Column(
                Modifier.fillMaxWidth().padding(top = DozorSpacing.s6),
                verticalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
            ) {
                ErrorNotice(stringResource((state.error ?: dev.dozor.core.api.ApiErrorCode.UNKNOWN).incidentMessageRes()))
                DozorButton(stringResource(R.string.incidents_retry), onClick = { vm.refresh() })
            }
            state.items.isEmpty() -> Text(
                stringResource(if (state.filter == IncidentFilter.OPEN) R.string.incidents_empty_open else R.string.incidents_empty),
                style = Dozor.type.body,
                color = Dozor.colors.textSecondary,
                modifier = Modifier.padding(top = DozorSpacing.s6, start = DozorSpacing.s3),
            )
            else -> LazyColumn(
                Modifier.fillMaxSize(),
                verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3),
            ) {
                items(state.items, key = { it.id }) { incident ->
                    IncidentRow(incident, me, state.names, now, selected = incident.id == selectedId) { onOpen(incident) }
                }
                if (state.nextCursor != null) {
                    item(key = "more") {
                        DozorTextButton(
                            stringResource(R.string.incidents_load_more),
                            onClick = vm::loadMore,
                            enabled = !state.loadingMore,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun FilterChips(selected: IncidentFilter, onSelect: (IncidentFilter) -> Unit) {
    val label = stringResource(R.string.incidents_filter_label)
    Row(
        Modifier.fillMaxWidth().selectableGroup().semantics { contentDescription = label },
        horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s3),
    ) {
        FilterChip(R.string.filter_open, R.drawable.ph_check, selected == IncidentFilter.OPEN) { onSelect(IncidentFilter.OPEN) }
        FilterChip(R.string.filter_mine, R.drawable.ph_user, selected == IncidentFilter.MINE) { onSelect(IncidentFilter.MINE) }
        FilterChip(R.string.filter_all, R.drawable.ph_list, selected == IncidentFilter.ALL) { onSelect(IncidentFilter.ALL) }
    }
}

@Composable
private fun FilterChip(labelRes: Int, iconRes: Int, selected: Boolean, onClick: () -> Unit) {
    val c = Dozor.colors
    Row(
        Modifier
            .heightIn(min = DozorSpacing.minTouch)
            .clip(Dozor.shapes.md)
            .background(if (selected) c.navPill else androidx.compose.ui.graphics.Color.Transparent)
            .border(1.dp, if (selected) c.accent else c.outline, Dozor.shapes.md)
            .selectable(selected = selected, onClick = onClick, role = Role.RadioButton)
            .padding(horizontal = DozorSpacing.s6),
        horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s2),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(iconRes), contentDescription = null, tint = if (selected) c.onProblem else c.textSecondary, modifier = Modifier.size(16.dp))
        Text(stringResource(labelRes), style = Dozor.type.caption.copy(fontSize = 13.sp), color = if (selected) c.onProblem else c.textSecondary)
    }
}

@Composable
private fun IncidentRow(
    incident: Incident,
    me: String,
    names: Map<String, String>,
    now: Long,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val c = Dozor.colors
    val critical = incident.severity == Severity.CRITICAL && incident.isOpen
    val shape = androidx.compose.foundation.shape.RoundedCornerShape(20.dp)
    Row(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(
                when {
                    selected -> c.navPill // M12: the incident shown next to the list
                    incident.isOpen -> c.surface
                    else -> androidx.compose.ui.graphics.Color.Transparent
                },
            )
            .then(IncidentRowLook.borderDp(critical = critical, selected = selected)?.let { Modifier.border(it.dp, c.accent, shape) } ?: Modifier)
            .then(if (selected) Modifier.semantics { this.selected = true } else Modifier)
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = 72.dp)
            .padding(horizontal = DozorSpacing.s6, vertical = DozorSpacing.s4 + DozorSpacing.s1),
        horizontalArrangement = Arrangement.spacedBy(14.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Box(
            // On the selected row (navPill) a navPill circle would vanish: it takes the surface there.
            Modifier.size(40.dp).clip(CircleShape).background(
                when {
                    critical && selected -> c.surface
                    critical -> c.navPill
                    else -> c.fill
                },
            ),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                painterResource(incident.iconRes()),
                contentDescription = null,
                tint = if (critical) c.onProblem else if (incident.isOpen) c.text else c.textMuted,
                modifier = Modifier.size(20.dp),
            )
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                incident.title.ifEmpty { stringResource(R.string.incident_number, incident.number) },
                style = Dozor.type.bodyMedium.copy(fontSize = 15.sp),
                color = if (incident.isOpen) c.text else c.textSecondary,
                maxLines = 2,
            )
            Text(rowSub(incident, me, names), style = Dozor.type.caption.copy(fontSize = 13.sp), color = c.textMuted, maxLines = 2)
        }
        val age = Ages.of(if (incident.isOpen) incident.startedAtMillis else incident.resolvedAtMillis ?: incident.startedAtMillis, now)
        if (age != null) Text(age.text(), style = Dozor.type.caption, color = c.textMuted)
    }
}

/**
 * The outline of a row. A critical open incident has the 1 dp accent outline of D3; the incident shown next to the list (M12) has a
 * thicker one, so a selected critical row does not look like any other critical row.
 */
internal object IncidentRowLook {
    const val CRITICAL_BORDER_DP = 1
    const val SELECTED_BORDER_DP = 2

    /** The width of the accent outline in dp; null: no outline. */
    fun borderDp(critical: Boolean, selected: Boolean): Int? = when {
        selected -> SELECTED_BORDER_DP
        critical -> CRITICAL_BORDER_DP
        else -> null
    }
}

@Composable
private fun rowSub(incident: Incident, me: String, names: Map<String, String>): String {
    val severity = stringResource(if (incident.severity == Severity.CRITICAL) R.string.severity_critical else R.string.severity_warning)
    val takenBy = IncidentPeople.takenBy(incident, me, names)
    val state = if (takenBy != null) {
        stringResource(R.string.state_taken_by, takenBy)
    } else {
        stringResource(
            when (incident.status) {
                IncidentStatus.RESOLVED -> R.string.state_resolved
                IncidentStatus.ACKNOWLEDGED -> if (incident.ackedBy != null && incident.ackedBy == me) R.string.state_mine else R.string.state_taken
                IncidentStatus.TRIGGERED -> R.string.state_untaken
            },
        )
    }
    return stringResource(R.string.row_sub, severity, state)
}
