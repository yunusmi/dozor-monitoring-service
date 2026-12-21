package dev.dozor.shell

import dev.dozor.core.company.CompanyStore
import dev.dozor.core.company.MemberDirectory
import dev.dozor.oncall.OnCallSource
import dev.dozor.profile.ProfileSource
import dev.dozor.profile.ViewerProfile
import dev.dozor.services.ServicesSource
import dev.dozor.widgets.WidgetSink
import kotlinx.coroutines.flow.StateFlow

/** What the tabs besides Incidents need, handed down by [DozorApp] so the shell itself never touches the container. */
class ShellDeps(
    val services: ServicesSource,
    val onCall: OnCallSource,
    val profile: ProfileSource,
    val viewer: ViewerProfile,
    val widgets: WidgetSink,
    /** Moves when the session owner changes (sign-out, another account): view models drop what they hold. */
    val sessionGeneration: StateFlow<Long>,
    /** The company of the session (T-394): the list, the choice, the notice of a lost membership. */
    val companies: CompanyStore,
    /** Names of the people of the current company. */
    val members: MemberDirectory,
) {
    /** Moves with the session AND with the company (switch, lost membership): company data is dropped on it. */
    val scopeGeneration: StateFlow<Long> get() = companies.generation
}
