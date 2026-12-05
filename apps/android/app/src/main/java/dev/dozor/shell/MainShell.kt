package dev.dozor.shell

import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import dev.dozor.R
import dev.dozor.alerts.IncidentLinks
import dev.dozor.core.api.ApiUser
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTopBar
import dev.dozor.core.design.contentWidth
import dev.dozor.incidents.IncidentDetailScreen
import dev.dozor.incidents.IncidentDetailViewModel
import dev.dozor.incidents.IncidentsListScreen
import dev.dozor.incidents.IncidentsListViewModel
import dev.dozor.incidents.IncidentsRepository
import dev.dozor.incidents.RejectionsDialog
import dev.dozor.oncall.OnCallScreen
import dev.dozor.oncall.OnCallViewModel
import dev.dozor.profile.ProfileScreen
import dev.dozor.profile.ProfileViewModel
import dev.dozor.services.ServiceDetailScreen
import dev.dozor.services.ServicesScreen
import dev.dozor.services.ServicesViewModel

enum class MainTab(@StringRes val label: Int, @DrawableRes val icon: Int) {
    Incidents(R.string.tab_incidents, R.drawable.ph_siren),
    Services(R.string.tab_services, R.drawable.ph_pulse),
    OnCall(R.string.tab_oncall, R.drawable.ph_calendar_dots),
    Profile(R.string.tab_profile, R.drawable.ph_user),
}

/**
 * The signed-in shell of the Android spec: a 64dp top bar, bottom navigation (Material 3 NavigationBar: its active
 * indicator is the 64x32 pill) and system Back. Each tab keeps its own view model, keyed by the user id, so another account
 * never sees the previous one's data (the view models also drop it themselves when the session generation moves).
 */
@Composable
fun MainShell(
    user: ApiUser,
    incidents: IncidentsRepository,
    deps: ShellDeps,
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
    // The service that is open on the Services tab.
    var serviceId by rememberSaveable { mutableStateOf<String?>(null) }
    // An alert asked to open an incident (a tap on a notification, "Открыть инцидент" on D1): open it once.
    val link by IncidentLinks.pending.collectAsState()
    LaunchedEffect(link) {
        val l = link ?: return@LaunchedEffect
        tabName = MainTab.Incidents.name
        openNumber = l.number
        openId = l.incidentId
        IncidentLinks.consume(l)
    }
    val inDetail = tab == MainTab.Incidents && openId != null
    val inServiceDetail = tab == MainTab.Services && serviceId != null
    BackHandler(enabled = tab != MainTab.Incidents) { tabName = MainTab.Incidents.name }
    BackHandler(enabled = inServiceDetail) { serviceId = null } // registered later, so it wins over the tab handler

    val queued by incidents.queued.collectAsState()
    val rejections by incidents.rejections.collectAsState()
    if (rejections.isNotEmpty()) {
        val shown = rejections
        RejectionsDialog(shown, onDismiss = { incidents.consumeRejections(shown.map { it.key }.toSet()) })
    }

    val listVm = viewModel<IncidentsListViewModel>(
        key = "incidents-list-${user.id}",
        factory = factory { IncidentsListViewModel(incidents, user.id, deps.widgets, clock) },
    )
    val servicesVm = viewModel<ServicesViewModel>(
        key = "services-${user.id}",
        factory = factory { ServicesViewModel(deps.services, deps.sessionGeneration, user.id, deps.widgets, clock) },
    )
    val servicesState by servicesVm.state.collectAsState()
    val viewerMe by deps.viewer.me.collectAsState()
    val viewerZone = viewerMe?.timezone ?: user.timezone

    Scaffold(
        containerColor = c.bg,
        topBar = {
            val title = when {
                inDetail -> stringResource(R.string.incident_number, openNumber)
                inServiceDetail -> servicesState.items.firstOrNull { it.id == serviceId }?.name ?: stringResource(tab.label)
                else -> stringResource(tab.label)
            }
            DozorTopBar(
                title,
                Modifier.background(c.bg).statusBarsPadding(),
                onBack = if (inDetail) ({ openId = null }) else if (inServiceDetail) ({ serviceId = null }) else null,
            )
        },
        bottomBar = {
            if (!inDetail && !inServiceDetail) NavigationBar(containerColor = c.surface, contentColor = c.text) {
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
                    MainTab.Profile -> {
                        val vm = viewModel<ProfileViewModel>(
                            key = "profile-${user.id}",
                            factory = factory { ProfileViewModel(deps.profile, deps.sessionGeneration, deps.viewer, user) },
                        )
                        ProfileScreen(vm, onOpenMfaSetup, onSignOut)
                    }
                    MainTab.Incidents -> {
                        val id = openId
                        if (id != null) {
                            val vm = viewModel<IncidentDetailViewModel>(
                                key = "incident-${user.id}-$id",
                                factory = factory { IncidentDetailViewModel(incidents, id) { listVm.refreshWidgets() } },
                            )
                            IncidentDetailScreen(vm, user.id, clock, onBack = { openId = null })
                        } else {
                            val vm = listVm
                            IncidentsListScreen(vm, user.id, clock, queued.size, onOpen = {
                                openNumber = it.number
                                openId = it.id
                            })
                        }
                    }
                    MainTab.Services -> {
                        val id = serviceId
                        if (id != null) {
                            ServiceDetailScreen(servicesState.items.firstOrNull { it.id == id }, servicesState.items, servicesState.environments)
                        } else {
                            ServicesScreen(servicesVm, onOpen = { serviceId = it.id })
                        }
                    }
                    MainTab.OnCall -> {
                        val vm = viewModel<OnCallViewModel>(
                            key = "oncall-${user.id}",
                            factory = factory { OnCallViewModel(deps.onCall, deps.sessionGeneration, user.id, deps.widgets, clock) },
                        )
                        OnCallScreen(vm, user.id, viewerZone, clock)
                    }
                }
            }
        }
    }
}
