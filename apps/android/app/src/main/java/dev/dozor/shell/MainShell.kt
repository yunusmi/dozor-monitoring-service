package dev.dozor.shell

import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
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
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.viewmodel.compose.viewModel
import dev.dozor.R
import dev.dozor.alerts.IncidentLinks
import dev.dozor.core.api.ApiUser
import dev.dozor.core.company.Company
import dev.dozor.core.company.CompanyRole
import dev.dozor.core.company.CompanyState
import dev.dozor.core.company.EnvScope
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTopBar
import dev.dozor.core.design.contentWidth
import dev.dozor.incidents.HelpRules
import dev.dozor.incidents.IncidentDetailScreen
import dev.dozor.incidents.IncidentDetailViewModel
import dev.dozor.incidents.IncidentPlaceholder
import dev.dozor.incidents.IncidentsListScreen
import dev.dozor.incidents.IncidentsListViewModel
import dev.dozor.incidents.IncidentsRepository
import dev.dozor.incidents.RejectionsDialog
import dev.dozor.oncall.OnCallScreen
import dev.dozor.oncall.OnCallViewModel
import dev.dozor.profile.NotificationRulesViewModel
import dev.dozor.profile.ProfileScreen
import dev.dozor.profile.ProfileViewModel
import dev.dozor.services.ServiceDetailScreen
import dev.dozor.services.ServiceDetailViewModel
import dev.dozor.services.ServicesScreen
import dev.dozor.services.ServicesViewModel
import kotlinx.coroutines.delay

/** How often a company used without the server's word (T-397, offline restart) is read again. */
private const val UNCONFIRMED_RECHECK_MILLIS = 15_000L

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
 * T-404 (M12): on a tablet ([ShellLayout]) Incidents and Services show the list and the open item side by side; the bottom bar
 * stays (the mockup shows no navigation rail), and system Back closes the open item first, as on a phone.
 */
@Composable
fun MainShell(
    user: ApiUser,
    /** The company of the session; null: the person is in none (company tabs show a notice and ask nothing of the server). */
    company: Company?,
    /** All companies of the person (the Profile switcher appears when there are several). */
    companies: List<Company>,
    onPickCompany: (String) -> Unit,
    incidents: IncidentsRepository,
    deps: ShellDeps,
    clock: () -> Long,
    onOpenMfaSetup: () -> Unit,
    onSignOut: () -> Unit,
    /** M5 "Сервер": the host of the session's API; null hides the row. */
    serverHost: String? = null,
    /** M5 "Тестовый алерт": opens M8. */
    onOpenTestAlert: (() -> Unit)? = {},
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
    // T-404 (M12): phones keep one column; a tablet shows the list and the open incident or service side by side.
    val configuration = LocalConfiguration.current
    val layout = remember(configuration.screenWidthDp, configuration.screenHeightDp) {
        ShellLayout.of(configuration.screenWidthDp, configuration.screenHeightDp)
    }
    val split = layout.splits(tab)
    val chrome = layout.chrome(tab, detailOpen = inDetail || inServiceDetail)
    BackHandler(enabled = tab != MainTab.Incidents) { tabName = MainTab.Incidents.name }
    BackHandler(enabled = inServiceDetail) { serviceId = null } // registered later, so it wins over the tab handler

    val queued by incidents.queued.collectAsState()
    val rejections by incidents.rejections.collectAsState()
    if (rejections.isNotEmpty()) {
        val shown = rejections
        RejectionsDialog(shown, onDismiss = { incidents.consumeRejections(shown.map { it.key }.toSet()) })
    }

    // View models of company data: keyed by the user AND the company (T-394), and reset by the scope generation, so another company
    // never sees what this one loaded. None without a company.
    val scopeKey = "${user.id}-${company?.id}"
    val onScopeMissing = { deps.companies.recheckSoon() }
    // T-397: the saved lists of this account and company (the cache follows the company store's scope).
    val offline = deps.companies.offline
    // A company used without the server's word (a restart without a connection) is read again until it is confirmed or lost.
    val companyState by deps.companies.state.collectAsState()
    val unconfirmed = (companyState as? CompanyState.Ready)?.confirmed == false
    LaunchedEffect(unconfirmed) {
        while (unconfirmed) {
            delay(UNCONFIRMED_RECHECK_MILLIS)
            deps.companies.recheckSoon()
        }
    }
    val listVm = if (company == null) null else viewModel<IncidentsListViewModel>(
        key = "incidents-list-$scopeKey",
        factory = factory {
            IncidentsListViewModel(
                incidents, user.id, deps.widgets, clock,
                scopeGeneration = deps.scopeGeneration,
                names = deps.members::names,
                onScopeMissing = onScopeMissing,
                offline = offline,
            )
        },
    )
    val servicesVm = if (company == null) null else viewModel<ServicesViewModel>(
        key = "services-$scopeKey",
        factory = factory { ServicesViewModel(deps.services, deps.scopeGeneration, user.id, deps.widgets, clock, onScopeMissing, offline) },
    )
    val servicesState = servicesVm?.state?.collectAsState()?.value
    val servicesItems = servicesState?.items.orEmpty()
    val servicesEnvironments = servicesState?.environments.orEmpty()
    val viewerMe by deps.viewer.me.collectAsState()
    val viewerZone = viewerMe?.timezone ?: user.timezone

    Scaffold(
        containerColor = c.bg,
        topBar = {
            // Two panes (M12): no bar, only the status-bar inset; the list pane has the heading.
            if (!chrome.topBar) {
                Box(Modifier.fillMaxWidth().background(c.bg).statusBarsPadding())
            } else {
                val title = when {
                    chrome.detailTitle && inDetail -> stringResource(R.string.incident_number, openNumber)
                    chrome.detailTitle && inServiceDetail -> servicesItems.firstOrNull { it.id == serviceId }?.name ?: stringResource(tab.label)
                    else -> stringResource(tab.label)
                }
                DozorTopBar(
                    title,
                    Modifier.background(c.bg).statusBarsPadding(),
                    onBack = when {
                        !chrome.topBarBack -> null
                        inDetail -> ({ openId = null })
                        inServiceDetail -> ({ serviceId = null })
                        else -> null
                    },
                )
            }
        },
        bottomBar = {
            if (chrome.bottomBar) NavigationBar(containerColor = c.surface, contentColor = c.text) {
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
            when (tab) {
                MainTab.Profile -> SingleColumn {
                    // The account is not company data: the profile follows the session only.
                    val vm = viewModel<ProfileViewModel>(
                        key = "profile-${user.id}",
                        factory = factory { ProfileViewModel(deps.profile, deps.sessionGeneration, deps.viewer, user) },
                    )
                    // The personal rules ARE company data (user_rules has org_id): keyed by the company and reset by the scope.
                    val rulesVm = if (company == null) null else viewModel<NotificationRulesViewModel>(
                        key = "rules-$scopeKey",
                        factory = factory {
                            NotificationRulesViewModel(
                                deps.profile,
                                company.id,
                                deps.scopeGeneration,
                                timezone = { deps.viewer.me.value?.timezone ?: user.timezone },
                                onScopeMissing = onScopeMissing,
                            )
                        },
                    )
                    ProfileScreen(
                        vm, company, companies, onPickCompany, onOpenMfaSetup, onSignOut,
                        rulesVm = rulesVm,
                        serverHost = serverHost,
                        onOpenTestAlert = onOpenTestAlert,
                    )
                }
                MainTab.Incidents -> {
                    if (listVm == null) {
                        SingleColumn { NoCompanyNotice() }
                    } else {
                        // Keyed by the incident: in two panes another incident replaces the shown one in place, and its screen state
                        // (the open sheet, the first load) must start afresh as it does when a phone opens D4 from the list.
                        val detail: @Composable (String) -> Unit = { id ->
                            key(id) {
                                val vm = viewModel<IncidentDetailViewModel>(
                                    key = "incident-$scopeKey-$id",
                                    factory = factory {
                                        // The row of the list stands in when the incident cannot be loaded without a connection (T-397).
                                        val listed = listVm.state.value
                                        val row = listed.items.firstOrNull { it.id == id }
                                        val at = listed.dataAtMillis
                                        IncidentDetailViewModel(
                                            incidents, id, onActed = { listVm.refreshWidgets(); listVm.refresh(silent = true) }, scopeGeneration = deps.scopeGeneration,
                                            initialPlaceholder = if (row != null && at != null) IncidentPlaceholder(row, at) else null,
                                            clock = clock,
                                        )
                                    },
                                )
                                // T-398: role and scope are passed fresh (a re-read of /me/orgs applies at once); unknown hides the status-page row.
                                IncidentDetailScreen(
                                    vm, user.id, clock, onBack = { openId = null },
                                    role = company?.role ?: CompanyRole.UNKNOWN,
                                    scope = company?.envScope ?: EnvScope.Unknown,
                                    // T-405: the "X" of "Запрошена помощь: X" (the profile's name when read, else the session's; else the email).
                                    requester = HelpRules.requesterOf(user.id, user.name, user.email, viewerMe?.id, viewerMe?.name, viewerMe?.email),
                                )
                            }
                        }
                        val list: @Composable () -> Unit = {
                            IncidentsListScreen(
                                listVm, user.id, clock, queued.size,
                                onOpen = {
                                    openNumber = it.number
                                    openId = it.id
                                },
                                selectedId = if (split) openId else null,
                            )
                        }
                        val id = openId
                        when {
                            split -> ListDetailPanes(layout, MainTab.Incidents.label, list, id, detail, R.string.tablet_pick_incident)
                            id != null -> SingleColumn { detail(id) }
                            else -> SingleColumn { list() }
                        }
                    }
                }
                MainTab.Services -> {
                    if (servicesVm == null || company == null) {
                        SingleColumn { NoCompanyNotice() }
                    } else {
                        // M4 (T-396): its own view model, keyed by the company, the service and the environment of the list, so its
                        // calls name the company it was opened in. Role and scope are passed fresh: a re-read of /me/orgs applies at once.
                        val detail: @Composable (String) -> Unit = { id ->
                            key(id) {
                                val item = servicesItems.firstOrNull { it.id == id }
                                val envId = servicesState?.envId
                                val detailVm = if (item == null) null else viewModel<ServiceDetailViewModel>(
                                    key = "service-$scopeKey-$id-$envId",
                                    factory = factory {
                                        ServiceDetailViewModel(deps.services, company.id, id, envId, deps.scopeGeneration, clock, onScopeMissing)
                                    },
                                )
                                ServiceDetailScreen(item, servicesItems, servicesEnvironments, detailVm, company.role, company.envScope, clock)
                            }
                        }
                        val list: @Composable () -> Unit = {
                            ServicesScreen(servicesVm, onOpen = { serviceId = it.id }, clock = clock, selectedId = if (split) serviceId else null)
                        }
                        val id = serviceId
                        when {
                            split -> ListDetailPanes(layout, MainTab.Services.label, list, id, detail, R.string.tablet_pick_service)
                            id != null -> SingleColumn { detail(id) }
                            else -> SingleColumn { list() }
                        }
                    }
                }
                MainTab.OnCall -> SingleColumn {
                    if (company == null) {
                        NoCompanyNotice()
                    } else {
                        val vm = viewModel<OnCallViewModel>(
                            key = "oncall-$scopeKey",
                            factory = factory {
                                OnCallViewModel(deps.onCall, deps.scopeGeneration, user.id, deps.widgets, clock, onScopeMissing, offline)
                            },
                        )
                        OnCallScreen(vm, user.id, viewerZone, clock)
                    }
                }
            }
        }
    }
}

/** The phone layout of every tab (and of the tabs without a detail on a tablet): one column, at most the content width, centred. */
@Composable
private fun SingleColumn(content: @Composable () -> Unit) {
    Column(Modifier.contentWidth().fillMaxWidth().padding(horizontal = DozorSpacing.s6)) { content() }
}

/**
 * M12: the list on the left at the width [layout] gives, on the surface colour with the tab's title as its heading (T-445; the
 * shell shows no top bar in two panes), a hairline, then the open detail (or a hint to pick one), its content capped at a readable
 * width and centred in the rest of the window.
 */
@Composable
private fun ListDetailPanes(
    layout: ShellLayout,
    @StringRes title: Int,
    list: @Composable () -> Unit,
    /** The open incident or service; null shows [placeholder]. */
    detailId: String?,
    detail: @Composable (String) -> Unit,
    @StringRes placeholder: Int,
) {
    val c = Dozor.colors
    Row(Modifier.fillMaxSize()) {
        Column(
            Modifier
                .width(layout.listPaneWidthDp.dp)
                .fillMaxHeight()
                .background(c.surface)
                .padding(start = DozorSpacing.s6, end = DozorSpacing.s6, top = DozorSpacing.s6),
            verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3),
        ) {
            Text(
                stringResource(title),
                style = Dozor.type.title.copy(fontSize = 24.sp, lineHeight = 29.sp),
                color = c.text,
                maxLines = 1,
                modifier = Modifier.padding(horizontal = DozorSpacing.s1).semantics { heading() },
            )
            list()
        }
        Box(Modifier.width(1.dp).fillMaxHeight().background(c.outline))
        Box(Modifier.weight(1f).fillMaxHeight(), contentAlignment = Alignment.TopCenter) {
            // The same top inset as the list pane (M12: both start 28 px down); the detail screens add their own small top gap.
            Column(
                Modifier
                    .widthIn(max = ShellLayout.DETAIL_MAX_WIDTH_DP.dp)
                    .fillMaxWidth()
                    .padding(start = DozorSpacing.s6, end = DozorSpacing.s6, top = DozorSpacing.s6),
            ) {
                if (detailId != null) {
                    detail(detailId)
                } else {
                    Text(
                        stringResource(placeholder),
                        style = Dozor.type.body,
                        color = c.textSecondary,
                        modifier = Modifier.padding(top = DozorSpacing.s6, start = DozorSpacing.s3),
                    )
                }
            }
        }
    }
}
