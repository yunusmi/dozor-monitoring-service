package dev.dozor.alerts

import dev.dozor.incidents.Iso
import dev.dozor.incidents.Severity

/**
 * One FCM data message of the notifier (contracts: push/index.ts `FcmDataMessage`, worker notifier/push/payload.ts), already
 * checked. Every value on the wire is a string. Two shapes:
 *  - [IncidentPush]: a page about an incident (critical, warning, escalation, recovery);
 *  - [NoticePush]: a page without an incident (round_invalid, escalation_invalid): text only, nothing to press.
 * The texts come from another party (the server builds them from check output and names people chose): they are shown as
 * plain text, never as markup, and are cleaned of control and bidi characters.
 */
sealed interface AlertPush {
    val severity: Severity
    val event: String
    val alertTitle: String
    val alertBody: String

    /**
     * The user id of the person paged (contracts PushData.recipient, T-314), lower-cased. Null when absent or not a user id: such a
     * page is not this account's ([RecipientGuard]), so it is never acted on or opened; only a sign-in notice is shown.
     */
    val recipient: String?
}

data class IncidentPush(
    val incidentId: String,
    val number: Long,
    override val severity: Severity,
    /** The incident title (`title`), at most 300 characters. */
    val title: String,
    val envId: String,
    /** When the incident escalates next; null when no level is pending. */
    val escalateAtMillis: Long?,
    /** One-time `dz_ack_` token of the actions (30 min, one use, this incident and this user). Null: nothing to act on. */
    val actionToken: String?,
    override val event: String,
    override val alertTitle: String,
    override val alertBody: String,
    /** The server asked for the `critical` channel (a critical incident that still asks for action). */
    val criticalChannel: Boolean,
    /**
     * The policy level the incident had when the push was built, sent back as `expect_level`. ASSUMPTION: not in the contract
     * yet (an additive field proposed in the T-112 report); read when present so the app can use it the day the worker sends it.
     */
    val escalationLevel: Int?,
    /**
     * When THIS device received the push (its clock), stamped by [PushParser.parseIncoming], never taken from the wire. The session
     * fallback of a button only acts for pages that arrived after the signed-in owner registered the device ([FallbackGuard]).
     */
    val receivedAtMillis: Long? = null,
    override val recipient: String? = null,
    /**
     * The id of the company the page belongs to (`org_id`, T-415), lower-cased. A session-path action sends it as `X-Dozor-Org`, so a
     * page of another company than the one chosen in the app is acted on in its own company. Null when absent (a page of a server
     * before T-415) or not an id: the session path then uses the chosen company, as before.
     */
    val org: String? = null,
) : AlertPush {
    /** The token never reaches a log or a crash report. */
    override fun toString(): String = "IncidentPush($event, ${severity.wire}, token=${if (actionToken != null) "***" else "none"})"
}

data class NoticePush(
    override val severity: Severity,
    override val event: String,
    override val alertTitle: String,
    override val alertBody: String,
    override val recipient: String? = null,
) : AlertPush {
    /** The texts and the recipient never reach a log or a crash report. */
    override fun toString(): String = "NoticePush($event, ${severity.wire})"
}

/** Wire names of the data keys and the values the app switches on. */
object PushKeys {
    const val INCIDENT_ID = "incident_id"
    const val NUMBER = "number"
    const val SEVERITY = "severity"
    const val TITLE = "title"
    const val ENV_ID = "env_id"
    const val ESCALATE_AT = "escalate_at"
    const val ACTION_TOKEN = "action_token"
    const val EVENT = "event"
    const val ALERT_TITLE = "alert_title"
    const val ALERT_BODY = "alert_body"
    const val CHANNEL = "channel"
    const val ESCALATION_LEVEL = "escalation_level"
    const val RECIPIENT = "recipient"

    /** The company of the page (T-415): its id only, never its name. */
    const val ORG_ID = "org_id"

    /** Local only: the receive time carried in our own intent extras. A value with this key from the wire is overwritten. */
    const val RECEIVED_AT = "dz_received_at"

    /** contracts ANDROID_CRITICAL_CHANNEL. */
    const val CRITICAL_CHANNEL = "critical"

    const val EVENT_RECOVERY = "recovery"
    const val EVENT_ESCALATION = "escalation"

    /** A notice 24 h before a shift (worker notifier/oncall texts.ts): no incident, routed to the D5 shift-reminders channel. */
    const val EVENT_SHIFT_REMINDER = "shift_reminder"

    /** The prefix of an action token (crypto TOKEN_PREFIXES.ack). */
    const val TOKEN_PREFIX = "dz_ack_"
}

/** Map of strings (FCM `RemoteMessage.data`, or the extras of our own intents) to an [AlertPush]. Pure: unit-tested. */
object PushParser {
    const val TITLE_MAX = 300
    const val ALERT_TITLE_MAX = 200
    const val ALERT_BODY_MAX = 1000
    const val TOKEN_MAX = 512
    const val EVENT_MAX = 64

    private val UUID = Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
    private val NUMBER = Regex("^[1-9]\\d{0,9}$")
    private val EVENT = Regex("^[a-z_]{1,$EVENT_MAX}$")

    /** Printable ASCII only: a token goes into an HTTP header, so a CR or LF (header injection) can never get there. */
    private val TOKEN = Regex("^${PushKeys.TOKEN_PREFIX}[\\x21-\\x7E]{1,${TOKEN_MAX - PushKeys.TOKEN_PREFIX.length}}$")

    // C0/C1 controls, surrogates, bidi controls (LRE..RLO, LRI..PDI, LRM, RLM, ALM) become spaces.
    private val UNSAFE = Regex("[\\p{Cc}\\p{Cs}\\u200E\\u200F\\u061C\\u202A-\\u202E\\u2066-\\u2069]")

    /**
     * Null when the message is not ours or is unusable (no texts and no incident). An incident part that fails its checks is
     * dropped and the message is shown as a notice: a page with a broken id must still reach the person, it just has no buttons.
     */
    fun parse(data: Map<String, String>): AlertPush? {
        val severity = Severity.fromWire(data[PushKeys.SEVERITY]) // an unknown severity counts as critical: never understate
        val event = data[PushKeys.EVENT]?.takeIf { EVENT.matches(it) } ?: if (severity == Severity.CRITICAL) "critical" else "warning"
        val alertTitle = clean(data[PushKeys.ALERT_TITLE], ALERT_TITLE_MAX)
        val alertBody = clean(data[PushKeys.ALERT_BODY], ALERT_BODY_MAX, keepLines = true)

        // Anything but a user id counts as no recipient: the page is then nobody's here (fails closed, RecipientGuard).
        val recipient = data[PushKeys.RECIPIENT]?.takeIf { UUID.matches(it) }?.lowercase()
        val id = data[PushKeys.INCIDENT_ID]?.takeIf { UUID.matches(it) }?.lowercase()
        val number = data[PushKeys.NUMBER]?.takeIf { NUMBER.matches(it) }?.toLongOrNull()
        if (id == null || number == null) {
            if (alertTitle.isEmpty() && alertBody.isEmpty()) return null
            return NoticePush(severity, event, alertTitle, alertBody, recipient)
        }
        val title = clean(data[PushKeys.TITLE], TITLE_MAX)
        val token = data[PushKeys.ACTION_TOKEN]?.takeIf { TOKEN.matches(it) }
        return IncidentPush(
            incidentId = id,
            number = number,
            severity = severity,
            title = title,
            envId = data[PushKeys.ENV_ID]?.takeIf { UUID.matches(it) }.orEmpty(),
            escalateAtMillis = Iso.parseMillis(data[PushKeys.ESCALATE_AT]),
            // A recovery never acts, whatever it carries.
            actionToken = if (event == PushKeys.EVENT_RECOVERY) null else token,
            event = event,
            alertTitle = alertTitle,
            alertBody = alertBody,
            criticalChannel = data[PushKeys.CHANNEL] == PushKeys.CRITICAL_CHANNEL && event != PushKeys.EVENT_RECOVERY,
            escalationLevel = data[PushKeys.ESCALATION_LEVEL]?.toIntOrNull()?.takeIf { it >= 0 },
            receivedAtMillis = data[PushKeys.RECEIVED_AT]?.toLongOrNull()?.takeIf { it > 0 },
            recipient = recipient,
            // Anything but an id counts as none: the session then acts in the chosen company (a request goes nowhere unnamed).
            org = data[PushKeys.ORG_ID]?.takeIf { UUID.matches(it) }?.lowercase(),
        )
    }

    /** A message from the push service: stamped with the receive time [nowMillis], whatever the sender put under that key. */
    fun parseIncoming(data: Map<String, String>, nowMillis: Long): AlertPush? =
        parse(data + (PushKeys.RECEIVED_AT to nowMillis.toString()))

    /** Back to the wire shape: the extras of our own intents carry the push this way and [parse] reads it again. */
    fun toData(push: IncidentPush): Map<String, String> = buildMap {
        put(PushKeys.INCIDENT_ID, push.incidentId)
        put(PushKeys.NUMBER, push.number.toString())
        put(PushKeys.SEVERITY, push.severity.wire)
        put(PushKeys.TITLE, push.title)
        if (push.envId.isNotEmpty()) put(PushKeys.ENV_ID, push.envId)
        push.escalateAtMillis?.let { put(PushKeys.ESCALATE_AT, java.time.Instant.ofEpochMilli(it).toString()) }
        push.actionToken?.let { put(PushKeys.ACTION_TOKEN, it) }
        put(PushKeys.EVENT, push.event)
        put(PushKeys.ALERT_TITLE, push.alertTitle)
        put(PushKeys.ALERT_BODY, push.alertBody)
        if (push.criticalChannel) put(PushKeys.CHANNEL, PushKeys.CRITICAL_CHANNEL)
        push.escalationLevel?.let { put(PushKeys.ESCALATION_LEVEL, it.toString()) }
        push.receivedAtMillis?.let { put(PushKeys.RECEIVED_AT, it.toString()) }
        push.recipient?.let { put(PushKeys.RECIPIENT, it) }
        push.org?.let { put(PushKeys.ORG_ID, it) }
    }

    /** Control and bidi characters become spaces (line ends kept in a body); trimmed; at most [max] chars, never a split pair. */
    fun clean(value: String?, max: Int, keepLines: Boolean = false): String {
        if (value.isNullOrEmpty()) return ""
        val cleaned = if (keepLines) value.split('\n').joinToString("\n") { UNSAFE.replace(it, " ") } else UNSAFE.replace(value, " ")
        val trimmed = cleaned.trim()
        if (trimmed.length <= max) return trimmed
        var end = max
        if (end > 0 && Character.isHighSurrogate(trimmed[end - 1])) end -= 1
        return trimmed.substring(0, end)
    }
}
