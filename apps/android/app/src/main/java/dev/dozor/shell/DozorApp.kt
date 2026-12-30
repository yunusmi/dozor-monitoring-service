package dev.dozor.shell

import android.content.Context
import androidx.activity.compose.BackHandler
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
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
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
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.Region
import dev.dozor.core.company.CompanyNotice
import dev.dozor.core.company.CompanyState
import dev.dozor.core.design.Dozor
import dev.dozor.profile.TestAlertDevice
import dev.dozor.profile.TestAlertScreen
import dev.dozor.profile.TestAlertViewModel
import kotlinx.coroutines.launch

/** Root: splash while the store is read, the signed-out flow, or the signed-in shell. */
@Composable
fun DozorApp(container: AppContainer, onServer: (ApiConfig) -> Boolean) {
    val sessionState by container.session.state.collectAsState()
    LaunchedEffect(Unit) { container.session.restore() }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current

    when (val s = sessionState) {
        SessionState.Loading -> Box(Modifier.fillMaxSize().background(Dozor.colors.bg))
        SessionState.SignedOut -> {
            val vm = viewModel<AuthViewModel>(factory = factory { AuthViewModel(container.authSource, container.session, server = container.server, scope = container.serverScope) { container.region.wire } })
            var region by rememberSaveable { mutableStateOf(container.region) }
            SignedOutFlow(
                vm,
                AuthFlowConfig(
                    server = container.server,
                    onServer = if (container.isDemo || container.server.isLocal) null else onServer,
                    showRegionPicker = Region.hasRegionChoice && container.localBackendUrl == null && !container.isDemo,
                    region = region,
                    onRegionChange = { region = it; container.region = it },
                ),
            )
        }
        is SessionState.SignedIn -> {
            var mfaSetupRun by rememberSaveable { mutableIntStateOf(0) } // 0 = closed; each open gets a fresh view model
            // M8 opened from the profile: the run number only grows, so every opening gets a fresh view model.
            var testAlertRun by rememberSaveable { mutableIntStateOf(0) }
            var testAlertOpen by rememberSaveable { mutableStateOf(false) }
            // M7/M8 after sign-in, once per account on this phone (T-395).
            val onboardingStore = remember(context) {
                OnboardingStore(context.getSharedPreferences(OnboardingStore.FILE + container.suffix, Context.MODE_PRIVATE))
            }
            val onboardingKey = PermissionOnboarding.key(container.session.activeRegion, s.user.id)
            var onboarding by rememberSaveable(onboardingKey) {
                mutableStateOf(if (container.server.isCustom) OnboardingStage.DONE else PermissionOnboarding.firstStage(onboardingStore.done(onboardingKey)))
            }
            val finishOnboarding = { next: OnboardingStage ->
                onboardingStore.markDone(onboardingKey)
                onboarding = next
            }
            // M5 "Сервер": the host of the session's API (the local backend in debug builds).
            val serverHost = ServerLabel.of(container.server.origin)
            val companies = container.shellDeps.companies
            val companyState by companies.state.collectAsState()
            val notice by companies.notice.collectAsState()
            // The first read of the companies, or a quiet re-read on every entry (a lost membership or a new company is noticed).
            LaunchedEffect(s.user.id) { companies.ensureLoaded() }
            val signOut = { scope.launch { container.session.signOut() }; Unit }
            // The shell leaves the composition while M8 (from the profile) or the 2FA setup covers it; its saved state (tab, open
            // incident or service) is kept here, so closing them returns to the Profile tab and not to Incidents. A new company or
            // account is a new key; the state of the one left is dropped (it would come back if the person switched back).
            val shellStates = rememberSaveableStateHolder()
            val shellKey = ShellStateKey.of(s.user.id, (companyState as? CompanyState.Ready)?.company?.id)
            val shellKeys = remember { ShellStateKey.Tracker() }
            LaunchedEffect(shellKey) { shellKeys.enter(shellKey)?.let(shellStates::removeState) }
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
                        when (onboarding) {
                            // M7, once per account on this phone, before the first shell. Leaving it in any way marks it seen.
                            OnboardingStage.PERMISSIONS -> {
                                BackHandler { finishOnboarding(OnboardingStage.DONE) }
                                PermissionsScreen(
                                    onNext = { finishOnboarding(OnboardingStage.TEST_ALERT) },
                                    onLater = { finishOnboarding(OnboardingStage.DONE) },
                                )
                            }
                            // M8 right after M7.
                            OnboardingStage.TEST_ALERT -> {
                                val vm = viewModel<TestAlertViewModel>(
                                    key = "test-alert-onboarding-${s.user.id}",
                                    factory = factory { TestAlertViewModel(TestAlertDevice(context)) },
                                )
                                val close = {
                                    vm.stop()
                                    onboarding = OnboardingStage.DONE
                                }
                                BackHandler(onBack = close)
                                TestAlertScreen(vm, onboarding = true, onClose = close)
                            }
                            OnboardingStage.DONE -> if (testAlertOpen) {
                                // M8 from the profile card: a fresh view model per opening.
                                val vm = viewModel<TestAlertViewModel>(
                                    key = "test-alert-$testAlertRun",
                                    factory = factory { TestAlertViewModel(TestAlertDevice(context)) },
                                )
                                val close = {
                                    vm.stop()
                                    testAlertOpen = false
                                }
                                BackHandler(onBack = close)
                                TestAlertScreen(vm, onboarding = false, onClose = close)
                            } else {
                                // A new company is a new shell: tabs, open screens and view models (keyed by the company too) start afresh.
                                key(ready?.company?.id) {
                                    shellStates.SaveableStateProvider(shellKey) {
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
                                            serverHost = serverHost,
                                            onOpenTestAlert = if (container.server.isCustom) null else ({
                                                testAlertRun += 1
                                                testAlertOpen = true
                                            }),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

/** Which saved state of [MainShell] is shown: one per account and company (no company: an empty id). */
internal object ShellStateKey {
    fun of(userId: String, companyId: String?): String = "shell|$userId|${companyId.orEmpty()}"

    /** Remembers the key in use; entering another one hands back the one left, whose saved state is dropped. */
    class Tracker {
        private var current: String? = null

        /** Enters [key]; returns the key left behind, or null (the first key, or the same one again). */
        fun enter(key: String): String? {
            val left = current?.takeIf { it != key }
            current = key
            return left
        }
    }
}

/** The host the session talks to ("app.dozor.run", "10.0.2.2:3000"); null when no valid origin can be built. */
internal fun serverHostOf(activeRegion: String?, pickerRegion: Region, localBackendUrl: String?): String? =
    try {
        ServerLabel.of(ApiConfig.of(Region.fromWire(activeRegion) ?: pickerRegion, localBackendUrl).origin)
    } catch (e: IllegalArgumentException) {
        null
    }

/** "https://app.dozor.run" -> "app.dozor.run". */
object ServerLabel {
    fun of(origin: String): String = origin.substringAfter("://").trimEnd('/')
}

internal fun <T : ViewModel> factory(build: () -> T): ViewModelProvider.Factory =
    object : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <V : ViewModel> create(modelClass: Class<V>): V = build() as V
    }
