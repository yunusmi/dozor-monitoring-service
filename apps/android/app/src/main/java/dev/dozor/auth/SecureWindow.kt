package dev.dozor.auth

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.view.WindowManager
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.platform.LocalContext

/**
 * Reference counter for FLAG_SECURE: the flag stays set while at least one screen that shows a secret is composed,
 * and is cleared only when the last one leaves. Pure, so it is unit-tested.
 */
class SecureFlagCounter(private val apply: (secure: Boolean) -> Unit) {
    private var holders = 0

    fun acquire() {
        holders += 1
        if (holders == 1) apply(true)
    }

    fun release() {
        if (holders == 0) return
        holders -= 1
        if (holders == 0) apply(false)
    }
}

private val counters = java.util.WeakHashMap<Activity, SecureFlagCounter>()

private fun counterFor(activity: Activity): SecureFlagCounter =
    counters.getOrPut(activity) {
        SecureFlagCounter { secure ->
            if (secure) activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
    }

/**
 * Put this in any screen that shows a secret (TOTP secret, backup codes): no screenshots, no screen recording,
 * and a blank thumbnail in the recent-apps list, for as long as the screen is composed.
 */
@Composable
fun SecureWindow() {
    val activity = LocalContext.current.findActivity()
    DisposableEffect(activity) {
        val counter = activity?.let { counterFor(it) }
        counter?.acquire()
        onDispose { counter?.release() }
    }
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}
