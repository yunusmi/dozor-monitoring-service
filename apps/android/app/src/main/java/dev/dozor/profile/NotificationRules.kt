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
 * What a severity switch knew when it was switched off on this screen: [rule] is the rule of that severity as it was read before
 * (null: there was none, the server's default applied). Switching on again gives exactly that back.
 */
data class BeforeOff(val rule: UserRule?)

/**
 * THE mapping between the M5 switches and the personal rules, in one place so it can change without touching the screen
 * (T-395: parity with iOS `NotificationToggles`; T-421: Q-133 answered 2026-12-23, "off" keeps a push-only rule).
 *
 *  - Critical / Warning, off: the rule of that severity keeps exactly one step, `push` at once ([OFF_STEPS]); its quiet hours and
 *    "only on my shift" stay (they only ever make it quieter). With no rule, one is added with the shift flag and quiet hours of the
 *    others (never quiet hours for Critical).
 *  - Critical / Warning, on: the steps the rule had before this screen switched it off, or no rule again when there was none. When
 *    the screen does not know (the push-only rule was read as it is), the default for "on" is `push` at once, which the rule already
 *    does, so nothing is sent.
 *  - What a severity switch shows: off only for a push-only rule that "off" created on this screen ([states] `switchedOff`). The
 *    contract has no marker (`UserRule` is strict) and iOS and the web keep none, so a push-only rule read from the server, or the
 *    mockup's own Warning rule, cannot be told apart from one "off" wrote: those show on, which is what "on" without known steps
 *    would write. No rule at all shows on: under the worker's interim policy of T-221 (`withoutRule: all_verified_contacts`) such a
 *    person gets every verified contact at once, so "off" never leaves the louder state on screen as "off".
 *  - "Только в мою смену": `only_on_shift` on every rule.
 *  - "Тихие часы 00–08, кроме Critical": `quiet_hours` 00:00-08:00 in the profile time zone on every rule but Critical.
 *  - Recovery: the top-level `recovery` field.
 */
object NotificationSwitchMapping {
    const val CRITICAL = "critical"
    const val WARNING = "warning"
    const val QUIET_FROM = "00:00"
    const val QUIET_TO = "08:00"

    /** The steps of a switched-off severity (Q-133): push at once, nothing else. */
    val OFF_STEPS: List<RuleStep> = listOf(RuleStep("push", 0))

    /** The severity has a rule, and every rule of it is push-only. */
    fun isPushOnly(doc: NotificationRules, severity: String): Boolean {
        val mine = doc.rules.filter { it.severity == severity }
        return mine.isNotEmpty() && mine.all { it.steps == OFF_STEPS }
    }

    /** The marks of [switchedOff] that still describe [doc]: a rule changed elsewhere (or removed) since is no longer "off". */
    fun stillOff(switchedOff: Map<String, BeforeOff>, doc: NotificationRules): Map<String, BeforeOff> =
        switchedOff.filterKeys { isPushOnly(doc, it) }

    /** [switchedOff]: the severities "off" made push-only on this screen; only those show off. */
    fun states(doc: NotificationRules, switchedOff: Set<String> = emptySet()): SwitchStates {
        val rules = doc.rules
        val nonCritical = rules.filter { it.severity != CRITICAL }
        val windows = nonCritical.mapNotNull { it.quietHours }.map { it.from to it.to }.distinct()
        val window = windows.singleOrNull() ?: (QUIET_FROM to QUIET_TO)
        return SwitchStates(
            critical = !(CRITICAL in switchedOff && isPushOnly(doc, CRITICAL)),
            warning = !(WARNING in switchedOff && isPushOnly(doc, WARNING)),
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
     * The document after [switch] was set to [on]. [timezone] is the profile zone (quiet hours); [before] what this screen knew when
     * it switched that severity off (only used when switching on). Returns [doc] itself when nothing changes (nothing is sent then).
     * The recovery switch is never set on a server that did not report it.
     */
    fun apply(doc: NotificationRules, switch: NotificationSwitch, on: Boolean, timezone: String, before: BeforeOff? = null): NotificationRules =
        when (switch) {
            NotificationSwitch.CRITICAL -> if (on) severityOn(doc, CRITICAL, before) else severityOff(doc, CRITICAL)
            NotificationSwitch.WARNING -> if (on) severityOn(doc, WARNING, before) else severityOff(doc, WARNING)
            NotificationSwitch.ONLY_ON_SHIFT ->
                if (doc.rules.all { it.onlyOnShift == on }) doc else doc.copy(rules = doc.rules.map { it.copy(onlyOnShift = on) })
            NotificationSwitch.QUIET_HOURS -> setQuietHours(doc, on, timezone)
            NotificationSwitch.RECOVERY -> if (doc.recovery == null || doc.recovery == on) doc else doc.copy(recovery = on)
        }

    /** Push only, never a deleted rule (Q-133): the rules of [severity] keep their quiet hours and shift flag, only the steps change. */
    private fun severityOff(doc: NotificationRules, severity: String): NotificationRules {
        if (doc.rules.any { it.severity == severity }) {
            if (isPushOnly(doc, severity)) return doc
            return doc.copy(rules = doc.rules.map { if (it.severity == severity) it.copy(steps = OFF_STEPS) else it })
        }
        if (doc.rules.size >= NotificationRulesWire.MAX_RULES) return doc
        val others = doc.rules
        // The shift flag and quiet hours of the others, so those two switches keep their meaning; quiet hours never for Critical.
        val onlyOnShift = others.isNotEmpty() && others.all { it.onlyOnShift }
        val quiet = if (severity == CRITICAL) null else others.firstOrNull { it.severity != CRITICAL }?.quietHours
        return doc.copy(rules = others + UserRule(severity, OFF_STEPS, quiet, onlyOnShift))
    }

    /**
     * Back to what [before] knew: the old steps (the current quiet hours and shift flag stay, they follow their own switches), or no
     * rule when there was none. Unknown ([before] null, or of another severity): the default for "on" is push at once, which a
     * push-only rule already does, so [doc] is returned. A severity without a rule is on already.
     */
    private fun severityOn(doc: NotificationRules, severity: String, before: BeforeOff?): NotificationRules {
        if (before == null || !isPushOnly(doc, severity)) return doc
        val old = before.rule ?: return doc.copy(rules = doc.rules.filter { it.severity != severity })
        if (old.severity != severity || old.steps.isEmpty() || old.steps == OFF_STEPS) return doc
        return doc.copy(rules = doc.rules.map { if (it.severity == severity) it.copy(steps = old.steps) else it })
    }

    private fun setQuietHours(doc: NotificationRules, on: Boolean, timezone: String): NotificationRules {
        if (doc.rules.none { it.severity != CRITICAL }) return doc
        val quiet = if (on) QuietHours(QUIET_FROM, QUIET_TO, timezone) else null
        val next = doc.rules.map { if (it.severity == CRITICAL) it else it.copy(quietHours = quiet) }
        return if (next == doc.rules) doc else doc.copy(rules = next)
    }
}
