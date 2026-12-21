package dev.dozor.alerts

/**
 * Where the FCM service hands what it receives: the alerts package ([AlertsGraph] in the app, a fake in the tests).
 * [onPage] shows a page that is already parsed and stamped; [onNewPushToken] stores the token and runs the device registration
 * (`POST /me/devices`) of [AlertsGraph.syncRegistration].
 */
interface PushSink {
    fun onPage(push: AlertPush)

    fun onNewPushToken(token: String)
}

/** What became of one FCM message. Only [code] is ever logged: never an id, a text, a token or a sender. */
enum class PushOutcome(val code: String) {
    /** Parsed and handed to the alerts package. */
    SHOWN("shown"),

    /** No data payload (a notification message, e.g. a test from the Firebase console): the notifier sends data messages only. */
    NO_DATA("no_data"),

    /** Sent to a topic: the notifier addresses device tokens only, the app subscribes to no topic. */
    TOPIC("topic"),

    /** More keys or characters than any message of the notifier (FCM caps a data payload at 4 KB). */
    TOO_LARGE("too_large"),

    /** Data that is not a Dozor page: no incident and no text to show (PushParser.parse is null). */
    NOT_A_PAGE("not_a_page"),
}

enum class TokenOutcome(val code: String) {
    /** Handed to the registration path. */
    HANDED_OVER("handed_over"),

    /** Not an FCM registration token as the server accepts it: nothing is stored, nothing is sent. */
    MALFORMED("malformed"),
}

/**
 * The FCM side of the alerts (T-373): `DozorMessagingService` is a thin shell over this class, so everything it decides is a JVM
 * unit test. A message that is not a Dozor page is dropped (fail closed: nothing is shown, nothing can be pressed); a Dozor page goes
 * through [PushParser.parseIncoming], which stamps the receive time on this device and drops the incident part of a page whose
 * fields are broken (the person still sees the text, without buttons). Unknown data keys are ignored by the parser.
 * Logging: one fixed line per message with an [PushOutcome.code], nothing from the message itself.
 */
class FcmBridge(
    private val sink: PushSink,
    private val clock: () -> Long,
    private val log: (String) -> Unit,
) {
    fun onMessage(from: String?, data: Map<String, String>): PushOutcome {
        val outcome = route(from, data)
        log("push ${outcome.code}")
        return outcome
    }

    private fun route(from: String?, data: Map<String, String>): PushOutcome {
        if (from != null && from.startsWith(TOPIC_PREFIX)) return PushOutcome.TOPIC
        if (data.isEmpty()) return PushOutcome.NO_DATA
        if (data.size > MAX_KEYS) return PushOutcome.TOO_LARGE
        var chars = 0L
        for ((key, value) in data) {
            chars += key.length + value.length
            if (chars > MAX_CHARS) return PushOutcome.TOO_LARGE
        }
        val push = PushParser.parseIncoming(data, clock()) ?: return PushOutcome.NOT_A_PAGE
        sink.onPage(push)
        return PushOutcome.SHOWN
    }

    /** A new registration token from FCM (first start, reinstall, rotation). Checked like the server checks it, then handed over. */
    fun onNewToken(token: String?): TokenOutcome {
        val trimmed = token?.trim()
        val outcome = if (trimmed != null && TOKEN.matches(trimmed)) {
            sink.onNewPushToken(trimmed)
            TokenOutcome.HANDED_OVER
        } else {
            TokenOutcome.MALFORMED
        }
        log("push token ${outcome.code}")
        return outcome
    }

    /**
     * FCM dropped messages it held for this phone (too many waiting, or offline for weeks). Which ones is not known, so nothing is
     * shown: a fixed log line only. The incident list would be the place to mark stale, but no such hook exists in the alerts
     * package (the list lives in dev.dozor.incidents and refreshes itself every 30 s and on entry, see IncidentsListScreen).
     */
    fun onDeleted() {
        log("push deleted_on_server")
    }

    companion object {
        const val TOPIC_PREFIX = "/topics/"

        /** The notifier sends at most 15 keys; room for additive fields. */
        const val MAX_KEYS = 32

        /** Keys plus values. FCM refuses a data payload over 4096 bytes, and a UTF-8 byte is at least one character. */
        const val MAX_CHARS = 4096L

        /**
         * The server's rule for an `android` push token (apps/api me.controller PUSH_TOKEN, equal to the worker's fcm.ts
         * REGISTRATION_TOKEN): a token it would refuse is never stored, so registration is not retried with it forever.
         */
        val TOKEN = Regex("^[A-Za-z0-9_:\\-.]{20,4096}$")
    }
}
