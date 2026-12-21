package dev.dozor.shell

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.ui.Modifier
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewmodel.compose.viewModel
import dev.dozor.AppContainer
import dev.dozor.auth.AuthFlowConfig
import dev.dozor.auth.AuthViewModel
import dev.dozor.auth.MfaSetupScreen
import dev.dozor.auth.MfaSetupViewModel
import dev.dozor.auth.SessionState
import dev.dozor.auth.SignedOutFlow
import dev.dozor.core.company.CompanyNotice
import dev.dozor.core.company.CompanyState
import dev.dozor.core.design.Dozor
import kotlinx.coroutines.launch

/** Root: splash while the store is read, the signed-out flow, or the signed-in shell. */
@Composable
fun DozorApp(container: AppContainer) {
    val sessionState by container.session.state.collectAsState()
    LaunchedEffect(Unit) { container.session.restore() }
    val scope = rememberCoroutineScope()

    when (val s = sessionState) {
        SessionState.Loading -> Box(Modifier.fillMaxSize().background(Dozor.colors.bg))
        SessionState.SignedOut -> {
            val vm = viewModel<AuthViewModel>(factory = factory { AuthViewModel(container.authSource, container.session) { container.region.wire } })
            var region by rememberSaveable { mutableStateOf(container.region) }
            SignedOutFlow(
                vm,
                AuthFlowConfig(
                    showRegionPicker = container.localBackendUrl == null && !container.isDemo,
                    region = region,
                    onRegionChange = { region = it; container.region = it },
                ),
            )
        }
        is SessionState.SignedIn -> {
            var mfaSetupRun by rememberSaveable { mutableIntStateOf(0) } // 0 = closed; each open gets a fresh view model
            val companies = container.shellDeps.companies
            val companyState by companies.state.collectAsState()
            val notice by companies.notice.collectAsState()
            // The first read of the companies, or a quiet re-read on every entry (a lost membership or a new company is noticed).
            LaunchedEffect(s.user.id) { companies.ensureLoaded() }
            val signOut = { scope.launch { container.session.signOut() }; Unit }
            val lost = notice as? CompanyNotice.Lost
            if (lost != null) CompanyLostDialog(lost, onDismiss = companies::consumeNotice)
            if (mfaSetupRun > 0) {
                val vm = viewModel<MfaSetupViewModel>(key = "mfa-setup-$mfaSetupRun", factory = factory { MfaSetupViewModel(container.authSource) })
                MfaSetupScreen(vm, onClose = {
                    vm.wipe()
                    mfaSetupRun = 0
                })
            } else {
                when (val cs = companyState) {
                    CompanyState.SignedOut, CompanyState.Loading -> CompanyLoadingScreen()
                    is CompanyState.Failed -> CompanyLoadFailedScreen(onRetry = { scope.launch { companies.load() } }, onSignOut = signOut)
                    is CompanyState.Choose -> CompanyPickerScreen(cs.companies, onPick = { id -> scope.launch { companies.select(id) } }, onSignOut = signOut)
                    CompanyState.NoCompany, is CompanyState.Ready -> {
                        val ready = cs as? CompanyState.Ready
                        // A new company is a new shell: tabs, open screens and view models (keyed by the company too) start afresh.
                        key(ready?.company?.id) {
                            MainShell(
                                user = s.user,
                                company = ready?.company,
                                companies = ready?.companies.orEmpty(),
                                onPickCompany = { id -> scope.launch { companies.select(id) } },
                                incidents = container.incidents,
                                deps = container.shellDeps,
                                clock = container.clock,
                                onOpenMfaSetup = { mfaSetupRun += 1 },
                                onSignOut = signOut,
                            )
                        }
                    }
                }
            }
        }
    }
}

internal fun <T : ViewModel> factory(build: () -> T): ViewModelProvider.Factory =
    object : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <V : ViewModel> create(modelClass: Class<V>): V = build() as V
    }
