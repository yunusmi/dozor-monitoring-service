package dev.dozor.shell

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
)
