package dev.dozor.alerts

import com.google.firebase.messaging.FirebaseMessaging

/**
 * Asks FCM for this phone's current registration token (T-317, from the T-373 review). A session start asks once, so a token whose
 * onNewToken was missed (the process was killed, the token came before any sign-in and was lost) still gets registered.
 */
fun interface PushTokenSource {
    /** Calls [onToken] later with the token, or never (no Firebase, a failure). Never throws. */
    fun fetch(onToken: (String?) -> Unit)

    companion object {
        /** The demo flavor and the JVM tests: no FCM, nothing is fetched. */
        val NONE = PushTokenSource { }
    }
}

/**
 * The FCM library's token. Without a Firebase config (no google-services.json, see the app README) Firebase is not initialised and
 * [FirebaseMessaging.getInstance] throws IllegalStateException: then nothing is fetched and nothing is registered, and the app
 * goes on. [log] gets a fixed line only, never the token.
 */
class FirebasePushTokenSource(
    private val log: (String) -> Unit,
    private val messaging: () -> FirebaseMessaging = FirebaseMessaging::getInstance,
) : PushTokenSource {
    // firebase-messaging 26 deprecates getToken for register() (the token then arrives in the service's onRegistered); getToken still
    // works and answers here, without depending on the service being called.
    @Suppress("DEPRECATION")
    override fun fetch(onToken: (String?) -> Unit) {
        try {
            messaging().token.addOnCompleteListener { task ->
                if (task.isSuccessful) onToken(task.result) else log("push token fetch_failed")
            }
        } catch (e: IllegalStateException) {
            log("push token no_firebase") // not initialised: no config file in this build
        } catch (e: RuntimeException) {
            log("push token fetch_failed")
        }
    }
}
