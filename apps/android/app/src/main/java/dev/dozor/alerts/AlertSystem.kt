package dev.dozor.alerts

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
import dev.dozor.R

/**
 * The platform side of D5: the notification channels, what the phone currently allows, and the system settings pages that fix it.
 *
 * Do Not Disturb: `setBypassDnd(true)` on the critical channel is kept by the system only when the app holds DND (notification policy)
 * access at the moment it creates the channel, or later re-submits it while the user has not touched the channel; otherwise the system
 * drops it. So "bypass DND" is always the user's choice: the D5 card opens the channel's page, where the user switches on
 * "Override Do Not Disturb", and [ensureChannels] re-submits the channel on every start so an app that was given DND access applies it.
 */
object AlertSystem {

    /** Creates (or refreshes the names of) every channel. Safe to call often; the user's own settings are never overwritten. */
    fun ensureChannels(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        nm.createNotificationChannels(AlertChannel.entries.map { channel(context, it) })
    }

    private fun channel(context: Context, ch: AlertChannel): NotificationChannel {
        val (name, description) = texts(ch)
        return NotificationChannel(ch.id, context.getString(name), importanceOf(ch.importance)).apply {
            this.description = context.getString(description)
            setShowBadge(ch != AlertChannel.RECOVERY)
            if (ch == AlertChannel.CRITICAL) {
                setBypassDnd(true)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                enableVibration(true)
                vibrationPattern = longArrayOf(0, 700, 300, 700, 300, 700)
                // The alarm stream: a critical page must be heard on a phone set to vibrate, like an alarm clock.
                setSound(
                    Settings.System.DEFAULT_NOTIFICATION_URI,
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ALARM)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build(),
                )
            } else {
                lockscreenVisibility = Notification.VISIBILITY_PRIVATE
            }
        }
    }

    fun importanceOf(importance: Importance): Int = when (importance) {
        Importance.LOW -> NotificationManager.IMPORTANCE_LOW
        Importance.DEFAULT -> NotificationManager.IMPORTANCE_DEFAULT
        Importance.HIGH -> NotificationManager.IMPORTANCE_HIGH
    }

    /** D5 names and subtitles. */
    fun texts(ch: AlertChannel): Pair<Int, Int> = when (ch) {
        AlertChannel.CRITICAL -> R.string.alert_channel_critical to R.string.alert_channel_critical_desc
        AlertChannel.ESCALATIONS -> R.string.alert_channel_escalations to R.string.alert_channel_escalations_desc
        AlertChannel.WARNINGS -> R.string.alert_channel_warnings to R.string.alert_channel_warnings_desc
        AlertChannel.RECOVERY -> R.string.alert_channel_recovery to R.string.alert_channel_recovery_desc
        AlertChannel.SHIFT_REMINDERS -> R.string.alert_channel_shift to R.string.alert_channel_shift_desc
    }

    /** What the phone allows right now. */
    fun state(context: Context): DeviceAlertState {
        val nm = context.getSystemService(NotificationManager::class.java)
        val critical = nm?.getNotificationChannel(AlertChannel.CRITICAL.id)
        val power = context.getSystemService(PowerManager::class.java)
        return DeviceAlertState(
            notificationsEnabled = NotificationManagerCompat.from(context).areNotificationsEnabled(),
            criticalChannelEnabled = critical != null && critical.importance != NotificationManager.IMPORTANCE_NONE,
            criticalBypassesDnd = critical?.canBypassDnd() == true,
            dndAccessGranted = nm?.isNotificationPolicyAccessGranted == true,
            canFullScreen = canUseFullScreenIntent(context),
            batteryOptimized = power != null && !power.isIgnoringBatteryOptimizations(context.packageName),
        )
    }

    /** Android 14 gives USE_FULL_SCREEN_INTENT by default only to calling and alarm apps; the user can grant it in settings. */
    fun canUseFullScreenIntent(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return true
        return context.getSystemService(NotificationManager::class.java)?.canUseFullScreenIntent() == true
    }

    /** The settings page that fixes [issue]. */
    fun settingsIntent(context: Context, issue: SetupIssue): Intent {
        val pkg = context.packageName
        return when (issue) {
            SetupIssue.NOTIFICATIONS_OFF -> appNotificationSettings(pkg)
            SetupIssue.CRITICAL_CHANNEL_OFF, SetupIssue.NO_DND_BYPASS ->
                Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, pkg)
                    .putExtra(Settings.EXTRA_CHANNEL_ID, AlertChannel.CRITICAL.id)
            SetupIssue.NO_FULL_SCREEN ->
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:$pkg"))
                } else {
                    appNotificationSettings(pkg)
                }
            // The list page needs no permission (the direct "ignore optimizations" request needs one that Play restricts).
            SetupIssue.BATTERY_OPTIMIZED -> Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
        }
    }

    /** All the app's channels (D5 is the system page). */
    fun appNotificationSettings(pkg: String): Intent =
        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, pkg)

    /** Opens [intent]; a firmware without that page gets the app's details page instead. */
    fun open(context: Context, intent: Intent) {
        val flags = Intent.FLAG_ACTIVITY_NEW_TASK
        try {
            context.startActivity(intent.addFlags(flags))
        } catch (e: ActivityNotFoundException) {
            try {
                context.startActivity(
                    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")).addFlags(flags),
                )
            } catch (e2: ActivityNotFoundException) {
                // nothing to open on this device
            }
        }
    }
}
