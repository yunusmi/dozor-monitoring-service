package dev.dozor.alerts

/**
 * What the phone allows the critical channel to do, read from the system ([AlertSystem.state]). Platform-free so the rules are
 * plain JVM tests.
 */
data class DeviceAlertState(
    /** POST_NOTIFICATIONS granted (Android 13+) and notifications of the app not switched off. */
    val notificationsEnabled: Boolean,
    /** The `critical` channel exists and is not muted (importance above NONE). */
    val criticalChannelEnabled: Boolean,
    /** The `critical` channel is allowed to override Do Not Disturb (by the user, or because the app had DND access when it set it). */
    val criticalBypassesDnd: Boolean,
    /** The app holds DND (notification policy) access, so it can set the bypass itself. */
    val dndAccessGranted: Boolean,
    /** Android 14+: USE_FULL_SCREEN_INTENT is granted. Always true below 14. */
    val canFullScreen: Boolean,
    /** The app is under battery optimization (pushes may arrive late on some firmware). */
    val batteryOptimized: Boolean,
)

/** One thing to fix, in the order the D5 card lists them. */
enum class SetupIssue {
    /** Nothing reaches the person at all. */
    NOTIFICATIONS_OFF,

    /** The user muted the critical channel. */
    CRITICAL_CHANNEL_OFF,

    /** A critical page will not sound in Do Not Disturb. */
    NO_DND_BYPASS,

    /** A critical page shows as a heads-up, not the D1 screen over the lock screen. */
    NO_FULL_SCREEN,

    /** D5: "Отключите оптимизацию батареи". */
    BATTERY_OPTIMIZED,
}

/** Pure: unit-tested. */
object AlertReadiness {
    fun issues(state: DeviceAlertState): List<SetupIssue> {
        if (!state.notificationsEnabled) return listOf(SetupIssue.NOTIFICATIONS_OFF) // the rest cannot help until this is fixed
        return buildList {
            if (!state.criticalChannelEnabled) add(SetupIssue.CRITICAL_CHANNEL_OFF)
            else {
                if (!state.criticalBypassesDnd) add(SetupIssue.NO_DND_BYPASS)
                if (!state.canFullScreen) add(SetupIssue.NO_FULL_SCREEN)
            }
            if (state.batteryOptimized) add(SetupIssue.BATTERY_OPTIMIZED)
        }
    }

    /**
     * `critical_allowed` of `POST /me/devices`: a critical page on this device really breaks through Do Not Disturb. The server uses
     * it to tell who can be woken up (on Android it does not change the FCM message: the channel decides on the device).
     */
    fun criticalAllowed(state: DeviceAlertState): Boolean =
        state.notificationsEnabled && state.criticalChannelEnabled && state.criticalBypassesDnd
}
