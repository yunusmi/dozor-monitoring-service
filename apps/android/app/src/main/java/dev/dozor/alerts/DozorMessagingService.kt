package dev.dozor.alerts

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * FCM (T-373, owner approved firebase-messaging in Q-115). Nothing is decided here: [FcmBridge] checks the message and hands it to
 * the alerts package. Runs on a background thread of the FCM library; the page is drawn at once, nothing waits for the network.
 * Without a Firebase config (no google-services.json, see the README) Firebase is not initialised and this service is never called.
 */
class DozorMessagingService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) {
        PushEntry.bridge(this).onMessage(message.from, message.data)
    }

    /**
     * firebase-messaging 26 deprecates this for [onRegistered], but still calls it when its "v1 registration" is off, so both are
     * handled. A token handed over twice is harmless: the registration runs only when something changed (RegistrationPolicy).
     */
    @Suppress("OVERRIDE_DEPRECATION")
    override fun onNewToken(token: String) {
        PushEntry.bridge(this).onNewToken(token)
    }

    override fun onRegistered(token: String) {
        PushEntry.bridge(this).onNewToken(token)
    }

    /** FCM dropped pages it held for this phone: a fixed log line ([FcmBridge.onDeleted]). */
    override fun onDeletedMessages() {
        PushEntry.bridge(this).onDeleted()
    }
}
