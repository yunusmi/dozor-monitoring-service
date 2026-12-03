package dev.dozor.shell

import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.dozor.R
import dev.dozor.core.api.ApiUser
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorButton
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTextButton
import dev.dozor.core.design.DozorTopBar
import dev.dozor.core.design.Kicker
import dev.dozor.core.design.contentWidth
import dev.dozor.incidents.IncidentDetailScreen
import dev.dozor.incidents.IncidentDetailViewModel
import dev.dozor.incidents.IncidentsListScreen
import dev.dozor.incidents.IncidentsListViewModel
import dev.dozor.incidents.IncidentsRepository
import dev.dozor.incidents.RejectionsDialog
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.mutableIntStateOf
import androidx.lifecycle.viewmodel.compose.viewModel

enum class MainTab(@StringRes val label: Int, @DrawableRes val icon: Int) {
    Incidents(R.string.tab_incidents, R.drawable.ph_siren),
    Services(R.string.tab_services, R.drawable.ph_pulse),
    OnCall(R.string.tab_oncall, R.drawable.ph_calendar_dots),
    Profile(R.string.tab_profile, R.drawable.ph_user),
}

/**
 * The signed-in shell of the Android spec: a 64dp top bar, bottom navigation (Material 3 NavigationBar: its active
 * indicator is the 64x32 pill) and system Back. Everything but Profile is a placeholder until its task lands.
 */
@Composable
fun MainShell(
    user: ApiUser,
    incidents: IncidentsRepository,
    clock: () -> Long,
    onOpenMfaSetup: () -> Unit,
    onSignOut: () -> Unit,
) {
    val c = Dozor.colors
    var tabName by rememberSaveable { mutableStateOf(MainTab.Incidents.name) }
    val tab = MainTab.valueOf(tabName)
    // The incident that is open on the Incidents tab (D4): its id and number (for the top bar before it has loaded).
    var openId by rememberSaveable { mutableStateOf<String?>(null) }
    var openNumber by rememberSaveable { mutableIntStateOf(0) }
    val inDetail = tab == MainTab.Incidents && openId != null
    BackHandler(enabled = tab != MainTab.Incidents) { tabName = MainTab.Incidents.name }

    val queued by incidents.queued.collectAsState()
    val rejections by incidents.rejections.collectAsState()
    if (rejections.isNotEmpty()) {
        val shown = rejections
        RejectionsDialog(shown, onDismiss = { incidents.consumeRejections(shown.map { it.key }.toSet()) })
    }

    Scaffold(
        containerColor = c.bg,
        topBar = {
            val title = if (inDetail) stringResource(R.string.incident_number, openNumber) else stringResource(tab.label)
            DozorTopBar(
                title,
                Modifier.background(c.bg).statusBarsPadding(),
                onBack = if (inDetail) ({ openId = null }) else null,
            )
        },
        bottomBar = {
            if (!inDetail) NavigationBar(containerColor = c.surface, contentColor = c.text) {
                MainTab.entries.forEach { item ->
                    NavigationBarItem(
                        selected = item == tab,
                        onClick = { tabName = item.name },
                        icon = { Icon(painterResource(item.icon), contentDescription = null, modifier = Modifier.size(24.dp)) },
                        label = { Text(stringResource(item.label), style = Dozor.type.caption) },
                        colors = NavigationBarItemDefaults.colors(
                            selectedIconColor = c.text,
                            selectedTextColor = c.text,
                            unselectedIconColor = c.navInactive,
                            unselectedTextColor = c.navInactive,
                            indicatorColor = c.navPill,
                        ),
                    )
                }
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.TopCenter) {
            Column(Modifier.contentWidth().fillMaxWidth().padding(horizontal = DozorSpacing.s6)) {
                when (tab) {
                    MainTab.Profile -> ProfileTab(user, onOpenMfaSetup, onSignOut)
                    MainTab.Incidents -> {
                        val id = openId
                        if (id != null) {
                            val vm = viewModel<IncidentDetailViewModel>(
                                key = "incident-${user.id}-$id",
                                factory = factory { IncidentDetailViewModel(incidents, id) },
                            )
                            IncidentDetailScreen(vm, user.id, clock, onBack = { openId = null })
                        } else {
                            val vm = viewModel<IncidentsListViewModel>(
                                key = "incidents-list-${user.id}",
                                factory = factory { IncidentsListViewModel(incidents, user.id) },
                            )
                            IncidentsListScreen(vm, user.id, clock, queued.size, onOpen = {
                                openNumber = it.number
                                openId = it.id
                            })
                        }
                    }
                    else -> Placeholder(tab)
                }
            }
        }
    }
}

@Composable
private fun Placeholder(tab: MainTab) {
    Column(
        Modifier.fillMaxWidth().padding(top = DozorSpacing.s8),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2),
    ) {
        Kicker(stringResource(R.string.placeholder_kicker))
        Text(stringResource(tab.label), style = Dozor.type.title, color = Dozor.colors.text)
        Text(stringResource(R.string.placeholder_body), style = Dozor.type.body, color = Dozor.colors.textSecondary)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ProfileTab(user: ApiUser, onOpenMfaSetup: () -> Unit, onSignOut: () -> Unit) {
    val c = Dozor.colors
    var confirmSignOut by rememberSaveable { mutableStateOf(false) }
    Column(
        Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(top = DozorSpacing.s6),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s6),
    ) {
        Column(
            Modifier.fillMaxWidth().border(1.dp, c.outline, Dozor.shapes.md).padding(DozorSpacing.s6),
            verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2),
        ) {
            Kicker(stringResource(R.string.profile_signed_in_as))
            Text(user.name ?: user.email, style = Dozor.type.section, color = c.text)
            if (user.name != null) Text(user.email, style = Dozor.type.body, color = c.textSecondary)
        }
        DozorButton(stringResource(R.string.profile_mfa_setup), onClick = onOpenMfaSetup)
        DozorTextButton(stringResource(R.string.profile_signout), onClick = { confirmSignOut = true })
    }

    if (confirmSignOut) {
        ModalBottomSheet(
            onDismissRequest = { confirmSignOut = false },
            containerColor = c.surface,
            contentColor = c.text,
            shape = Dozor.shapes.lg,
        ) {
            Column(
                Modifier.fillMaxWidth().padding(horizontal = DozorSpacing.s8, vertical = DozorSpacing.s6),
                verticalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
            ) {
                Text(stringResource(R.string.signout_title), style = Dozor.type.section, color = c.text)
                Text(stringResource(R.string.signout_body), style = Dozor.type.body, color = c.textSecondary)
                DozorButton(stringResource(R.string.signout_confirm), onClick = {
                    confirmSignOut = false
                    onSignOut()
                })
                DozorTextButton(stringResource(R.string.cancel), onClick = { confirmSignOut = false })
            }
        }
    }
}
