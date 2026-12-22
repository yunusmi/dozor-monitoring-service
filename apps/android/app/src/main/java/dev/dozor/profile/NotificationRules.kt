package dev.dozor.profile

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull

/**
 * Personal notification rules of the member in the current company (`GET/PUT /me/notification-rules`, contracts `me/index.ts`
 * `UserRulesResponse` / `UserRulesBody`, DATA_MODEL `user_rules`). A PUT replaces the whole document, so the app writes back exactly
 * what it read except the one field a switch changed. Anything it cannot read faithfully makes the whole answer unreadable
 * ([NotificationRulesWire.decode] throws): writing back a partial list would delete the rules the app did not understand.
 */
data class RuleStep(val channel: String, val delaySeconds: Int)

data class QuietHours(val from: String, val to: String, val timezone: String?)

data class UserRule(
    /** Kept as the server wrote it (`critical`, `warning`); a severity this release does not know is written back unchanged. */
    val severity: String,
    val steps: List<RuleStep>,
    val quietHours: QuietHours?,
    val onlyOnShift: Boolean,
)

data class NotificationRules(
    val rules: List<UserRule>,
    /**
     * The M5 "Recovery" switch (T-392). Null: the server did not send the field, so it does not store the switch yet; the app then
     * hides the switch and never sends the key (an absent key keeps the stored choice on a server that has it).
     */
    val recovery: Boolean?,
)

/** The wire form, by hand: the request schema is strict (exact keys), and the read side must fail closed, never drop a rule. */
object NotificationRulesWire {
    /** Contract bounds: `list(UserRule, 10)`, `steps` 1..10, `delay_s` 0..86 400, `ClockTime` HH:MM. */
    const val MAX_RULES = 10
    const val MAX_STEPS = 10
    const val MAX_DELAY_S = 86_400
    private const val MAX_TEXT = 64
    private val CLOCK = Regex("^([01][0-9]|2[0-3]):[0-5][0-9]$")
    private val WORD = Regex("^[a-z_]{1,32}$")

    fun decode(element: JsonElement): NotificationRules {
        val root = element as? JsonObject ?: malformed()
        val list = root["rules"] as? JsonArray ?: malformed()
        if (list.size > MAX_RULES) malformed()
        val recovery = when (val r = root["recovery"]) {
            null, JsonNull -> null
            is JsonPrimitive -> if (r.isString) malformed() else r.booleanOrNull ?: malformed()
            else -> malformed()
        }
        return NotificationRules(list.map(::rule), recovery)
    }

    private fun rule(element: JsonElement): UserRule {
        val o = element as? JsonObject ?: malformed()
        val severity = word(o["severity"])
        val steps = o["steps"] as? JsonArray ?: malformed()
        if (steps.isEmpty() || steps.size > MAX_STEPS) malformed()
        val quiet = when (val q = o["quiet_hours"]) {
            null, JsonNull -> null
            is JsonObject -> QuietHours(
                from = clock(q["from"]),
                to = clock(q["to"]),
                timezone = when (val tz = q["timezone"]) {
                    null, JsonNull -> null
                    else -> text(tz)
                },
            )
            else -> malformed()
        }
        val onlyOnShift = when (val s = o["only_on_shift"]) {
            null, JsonNull -> false
            is JsonPrimitive -> if (s.isString) malformed() else s.booleanOrNull ?: malformed()
            else -> malformed()
        }
        return UserRule(severity, steps.map(::step), quiet, onlyOnShift)
    }

    private fun step(element: JsonElement): RuleStep {
        val o = element as? JsonObject ?: malformed()
        val delay = (o["delay_s"] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull ?: malformed()
        if (delay < 0 || delay > MAX_DELAY_S) malformed()
        return RuleStep(word(o["channel"]), delay)
    }

    private fun word(element: JsonElement?): String = text(element).takeIf { WORD.matches(it) } ?: malformed()

    private fun clock(element: JsonElement?): String = text(element).takeIf { CLOCK.matches(it) } ?: malformed()

    private fun text(element: JsonElement?): String {
        val p = element as? JsonPrimitive ?: malformed()
        if (!p.isString || p.content.length > MAX_TEXT) malformed()
        return p.content
    }

    /** Exactly the keys of `UserRulesBody`: `quiet_hours` is nullable, not optional, so an absent one is an explicit null. */
    fun encode(value: NotificationRules): JsonObject {
        val body = LinkedHashMap<String, JsonElement>()
        body["rules"] = JsonArray(value.rules.map(::encodeRule))
        if (value.recovery != null) body["recovery"] = JsonPrimitive(value.recovery)
        return JsonObject(body)
    }

    private fun encodeRule(rule: UserRule): JsonObject {
        val quiet = rule.quietHours?.let { q ->
            val m = LinkedHashMap<String, JsonElement>()
            m["from"] = JsonPrimitive(q.from)
            m["to"] = JsonPrimitive(q.to)
            if (q.timezone != null) m["timezone"] = JsonPrimitive(q.timezone)
            JsonObject(m)
        } ?: JsonNull
        return JsonObject(
            linkedMapOf(
                "severity" to JsonPrimitive(rule.severity),
                "steps" to JsonArray(rule.steps.map { JsonObject(linkedMapOf("channel" to JsonPrimitive(it.channel), "delay_s" to JsonPrimitive(it.delaySeconds))) }),
                "quiet_hours" to quiet,
                "only_on_shift" to JsonPrimitive(rule.onlyOnShift),
            ),
        )
    }

    private fun malformed(): Nothing = throw ApiException(ApiErrorCode.MALFORMED_RESPONSE)
}

/** The switches of M5, in the mockup's order. [RECOVERY] exists only when the server reports the field. */
enum class NotificationSwitch { CRITICAL, WARNING, ONLY_ON_SHIFT, QUIET_HOURS, RECOVERY }

/** What the M5 switches show for a rules document. */
data class SwitchStates(
    val critical: Boolean,
    val warning: Boolean,
    val onlyOnShift: Boolean,
    val quietHours: Boolean,
    /** Null: the server does not know the switch (hidden). */
    val recovery: Boolean?,
    /** "Only on my shift" needs at least one rule to carry the flag. */
    val onlyOnShiftApplicable: Boolean,
    /** Quiet hours never apply to Critical: they need a rule that is not Critical. */
    val quietHoursApplicable: Boolean,
    /** The window the quiet switch shows: the one all non-critical rules share, else the default 00:00-08:00. */
    val quietFrom: String = NotificationSwitchMapping.QUIET_FROM,
    val quietTo: String = NotificationSwitchMapping.QUIET_TO,
)

/**
 * THE mapping between the M5 switches and the personal rules, in one place so it can change without touching the screen
 * (owner decision for T-395: parity with iOS `NotificationToggles`).
 *
 *  - Critical / Warning: a rule of that severity exists. Off removes the rule; on adds `push` at once (or the steps the rule had
 *    before it was switched off in this screen), with the "only on my shift" and quiet hours of the others.
 *  - "Только в мою смену": `only_on_shift` on every rule.
 *  - "Тихие часы 00–08, кроме Critical": `quiet_hours` 00:00-08:00 in the profile time zone on every rule but Critical.
 *  - Recovery: the top-level `recovery` field.
 *
 * KNOWN RISK (owner question, recorded by the orchestrator): under the worker's interim policy of T-221 (`withoutRule:
 * all_verified_contacts`) a person with NO rule for a severity gets every verified contact at once. So "off" here currently means
 * "all contacts", not "silence"; the contract cannot express "do not notify me" (a rule needs at least one step).
 */
object NotificationSwitchMapping {
    const val CRITICAL = "critical"
    const val WARNING = "warning"
    const val QUIET_FROM = "00:00"
    const val QUIET_TO = "08:00"

    fun states(doc: NotificationRules): SwitchStates {
        val rules = doc.rules
        val nonCritical = rules.filter { it.severity != CRITICAL }
        val windows = nonCritical.mapNotNull { it.quietHours }.map { it.from to it.to }.distinct()
        val window = windows.singleOrNull() ?: (QUIET_FROM to QUIET_TO)
        return SwitchStates(
            critical = rules.any { it.severity == CRITICAL },
            warning = rules.any { it.severity == WARNING },
            onlyOnShift = rules.isNotEmpty() && rules.all { it.onlyOnShift },
            quietHours = nonCritical.isNotEmpty() && nonCritical.all { it.quietHours != null },
            recovery = doc.recovery,
            onlyOnShiftApplicable = rules.isNotEmpty(),
            quietHoursApplicable = nonCritical.isNotEmpty(),
            quietFrom = window.first,
            quietTo = window.second,
        )
    }

    /**
     * The document after [switch] was set to [on]. [timezone] is the profile zone (quiet hours); [restoring] the rule of that
     * severity as it was before this screen switched it off, so off-on gives the old steps back. Returns [doc] itself when nothing
     * changes (nothing is sent then). The recovery switch is never set on a server that did not report it.
     */
    fun apply(doc: NotificationRules, switch: NotificationSwitch, on: Boolean, timezone: String, restoring: UserRule? = null): NotificationRules =
        when (switch) {
            NotificationSwitch.CRITICAL -> setSeverity(doc, CRITICAL, on, timezone, restoring)
            NotificationSwitch.WARNING -> setSeverity(doc, WARNING, on, timezone, restoring)
            NotificationSwitch.ONLY_ON_SHIFT ->
                if (doc.rules.all { it.onlyOnShift == on }) doc else doc.copy(rules = doc.rules.map { it.copy(onlyOnShift = on) })
            NotificationSwitch.QUIET_HOURS -> setQuietHours(doc, on, timezone)
            NotificationSwitch.RECOVERY -> if (doc.recovery == null || doc.recovery == on) doc else doc.copy(recovery = on)
        }

    private fun setSeverity(doc: NotificationRules, severity: String, on: Boolean, timezone: String, restoring: UserRule?): NotificationRules {
        val has = doc.rules.any { it.severity == severity }
        if (!on) return if (has) doc.copy(rules = doc.rules.filter { it.severity != severity }) else doc
        if (has || doc.rules.size >= NotificationRulesWire.MAX_RULES) return doc
        val others = doc.rules
        val steps = restoring?.takeIf { it.severity == severity }?.steps?.takeIf { it.isNotEmpty() } ?: listOf(RuleStep("push", 0))
        val onlyOnShift = if (others.isEmpty()) restoring?.onlyOnShift ?: false else others.all { it.onlyOnShift }
        // Quiet hours never for Critical; otherwise those of the other non-critical rules, so the quiet switch keeps its meaning.
        val otherQuiet = others.firstOrNull { it.severity != CRITICAL }
        val quiet = when {
            severity == CRITICAL -> null
            otherQuiet != null -> otherQuiet.quietHours
            else -> restoring?.quietHours
        }
        return doc.copy(rules = others + UserRule(severity, steps, quiet, onlyOnShift))
    }

    private fun setQuietHours(doc: NotificationRules, on: Boolean, timezone: String): NotificationRules {
        if (doc.rules.none { it.severity != CRITICAL }) return doc
        val quiet = if (on) QuietHours(QUIET_FROM, QUIET_TO, timezone) else null
        val next = doc.rules.map { if (it.severity == CRITICAL) it else it.copy(quietHours = quiet) }
        return if (next == doc.rules) doc else doc.copy(rules = next)
    }
}
