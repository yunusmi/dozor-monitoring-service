package dev.dozor.shell

import android.content.SharedPreferences
import dev.dozor.alerts.AlertReadiness
import dev.dozor.alerts.DeviceAlertState
import dev.dozor.alerts.SetupIssue

/** The rows of M7 on Android, in the mockup's order. The mockup's "Календарь" row is left out (owner decision for T-395). */
enum class PermissionRow { CRITICAL, NOTIFICATIONS }

/** Where the sign-in onboarding is: M7 (permissions, step 2 of 3), M8 (test alert, step 3 of 3), or done. */
enum class OnboardingStage { PERMISSIONS, TEST_ALERT, DONE }

/** The pure rules of M7. */
object PermissionOnboarding {
    /** Sign-in is step 1, M7 step 2, M8 step 3. */
    const val STEPS = 3

    /**
     * Critical alerts are "allowed" when a critical page really wakes the person: notifications on, the critical channel on and allowed
     * to break through Do Not Disturb, and the full-screen alert allowed (Android 14+).
     */
    fun granted(row: PermissionRow, state: DeviceAlertState): Boolean = when (row) {
        PermissionRow.CRITICAL -> AlertReadiness.criticalAllowed(state) && state.canFullScreen
        PermissionRow.NOTIFICATIONS -> state.notificationsEnabled
    }

    /** What the main button fixes next; null: everything of M7 is allowed. Battery optimization stays with the profile's D5 card. */
    fun nextIssue(state: DeviceAlertState): SetupIssue? =
        AlertReadiness.issues(state).firstOrNull { it != SetupIssue.BATTERY_OPTIMIZED }

    /** The onboarding is shown once per account on this phone: the key names the region and the user (an id, not personal data). */
    fun key(region: String?, userId: String): String = "perm_onboarding_done:${region ?: "-"}|$userId"

    /** First stage for an account: M7 unless it was already seen here. */
    fun firstStage(done: Boolean): OnboardingStage = if (done) OnboardingStage.DONE else OnboardingStage.PERMISSIONS
}

/** Which accounts saw the onboarding on this phone (app-private preferences; no secrets). Kept after a sign-out on purpose. */
class OnboardingStore(private val prefs: SharedPreferences) {
    fun done(key: String): Boolean = prefs.getBoolean(key, false)

    fun markDone(key: String) {
        prefs.edit().putBoolean(key, true).apply()
    }

    companion object {
        const val FILE = "dozor_onboarding"
    }
}
