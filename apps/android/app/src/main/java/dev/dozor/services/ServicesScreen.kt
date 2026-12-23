package dev.dozor.services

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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.dozor.R
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorButton
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.ErrorNotice
import dev.dozor.core.design.Kicker
import dev.dozor.core.offline.OfflineStatus
import dev.dozor.core.offline.StaleBanner
import dev.dozor.shell.generalMessageRes
import kotlinx.coroutines.delay

private const val AUTO_REFRESH_MILLIS = 30_000L

/** M3: environment pills, "N of M are healthy", then the services, problems first. */
@Composable
fun ServicesScreen(
    vm: ServicesViewModel,
    onOpen: (ServiceItem) -> Unit,
    clock: () -> Long = System::currentTimeMillis,
    /** T-404: the service shown in the detail pane next to the list (tablets); null on phones. */
    selectedId: String? = null,
) {
    val state by vm.state.collectAsState()
    // Entering the screen (also after a sign-out and back in) loads; what is already shown stays until it arrives.
    LaunchedEffect(Unit) { vm.refresh(silent = vm.state.value.loaded) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(AUTO_REFRESH_MILLIS)
            vm.refresh(silent = true)
        }
    }

    // T-397: data that is not this run's fresh answer says so, with its time.
    val stale = OfflineStatus.of(state.error, state.dataAtMillis, state.fromCache)
    val shownAt = state.dataAtMillis

    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(DozorSpacing.s4)) {
        if (stale != null && shownAt != null) StaleBanner(stale, shownAt, clock, onRetry = { vm.refresh() })
        if (state.environments.size > 1) EnvironmentPills(state.environments, state.envId, vm::selectEnvironment)
        when {
            state.loading && state.items.isEmpty() && !state.loaded -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(color = Dozor.colors.accent, strokeWidth = 2.dp, modifier = Modifier.size(28.dp))
            }
            state.error != null && state.items.isEmpty() && shownAt == null -> Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s4)) {
                ErrorNotice(stringResource((state.error ?: ApiErrorCode.UNKNOWN).generalMessageRes()))
                DozorButton(stringResource(R.string.incidents_retry), onClick = { vm.refresh() })
            }
            state.items.isEmpty() -> Text(
                stringResource(R.string.services_empty),
                style = Dozor.type.body,
                color = Dozor.colors.textSecondary,
                modifier = Modifier.padding(top = DozorSpacing.s6, start = DozorSpacing.s3),
            )
            else -> LazyColumn(Modifier.fillMaxSize()) {
                item(key = "summary") { SummaryCard(state.summary) }
                items(state.items, key = { it.id }) { item -> ServiceRow(item, selected = item.id == selectedId) { onOpen(item) } }
            }
        }
    }
}

@Composable
private fun EnvironmentPills(envs: List<ServiceEnvironment>, selected: String?, onSelect: (String) -> Unit) {
    val label = stringResource(R.string.services_env_label)
    Row(
        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).selectableGroup().semantics { contentDescription = label },
        horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s3),
    ) {
        envs.forEach { env ->
            val on = env.id == selected
            val c = Dozor.colors
            Box(
                Modifier
                    .heightIn(min = DozorSpacing.minTouch)
                    .clip(Dozor.shapes.md)
                    .background(if (on) c.navPill else Color.Transparent)
                    .border(1.dp, if (on) c.accent else c.outline, Dozor.shapes.md)
                    .selectable(selected = on, onClick = { onSelect(env.id) }, role = Role.RadioButton)
                    .padding(horizontal = DozorSpacing.s6),
                contentAlignment = Alignment.Center,
            ) {
                Text(env.name, style = Dozor.type.bodyMedium, color = if (on) c.onProblem else c.textSecondary, maxLines = 1)
            }
        }
    }
}

@Composable
private fun SummaryCard(summary: ServicesSummary) {
    val c = Dozor.colors
    Column(
        Modifier.fillMaxWidth().border(1.dp, c.outline, Dozor.shapes.md).padding(DozorSpacing.s6),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s1),
    ) {
        Kicker(stringResource(R.string.services_now))
        Text(
            stringResource(R.string.services_summary, summary.ok, summary.total),
            style = Dozor.type.title,
            color = if (summary.allOk) c.text else c.onProblem,
        )
    }
}

@Composable
private fun ServiceRow(item: ServiceItem, selected: Boolean, onClick: () -> Unit) {
    val c = Dozor.colors
    val state = stringResource(item.health.labelRes())
    val sub = listOfNotNull(ServiceTypes.label(item.type), item.ownerTeam).joinToString(" \u00b7 ")
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            // T-404: the service shown next to the list (tablets) is marked as in M12; phones never pass a selection.
            .then(
                if (selected) {
                    Modifier.clip(Dozor.shapes.md).background(c.navPill).border(1.dp, c.accent, Dozor.shapes.md)
                } else {
                    Modifier
                },
            )
            .clickable(role = Role.Button, onClick = onClick)
            .semantics {
                contentDescription = "${item.name}, $state"
                if (selected) this.selected = true
            }
            .padding(vertical = DozorSpacing.s4, horizontal = if (selected) DozorSpacing.s3 else 0.dp),
        horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s4 + DozorSpacing.s1),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        HealthDot(item.health)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(item.name, style = Dozor.type.bodyMedium.copy(fontSize = 15.sp), color = c.text, maxLines = 1)
            Text(sub, style = Dozor.type.caption, color = c.textMuted, maxLines = 1)
        }
        Text(state, style = Dozor.type.caption.copy(fontSize = 13.sp), color = item.health.textColor())
    }
}
