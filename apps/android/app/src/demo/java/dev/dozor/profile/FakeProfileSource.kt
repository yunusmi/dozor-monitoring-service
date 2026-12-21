package dev.dozor.profile

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.delay

/** The `/me` of the `demo` flavor and the unit tests: keeps the person in memory and checks the same rules as the contract. */
class FakeProfileSource(
    /** The person signed in now (the session knows it); a different id than the one held starts from this again. */
    private val initial: () -> ProfileMe,
    private val latencyMillis: Long = 0,
) : ProfileSource {

    private var held: ProfileMe? = null

    private var current: ProfileMe
        get() {
            val seed = initial()
            val h = held
            if (h == null || h.id != seed.id) held = seed.copy(mfaEnabled = seed.mfaEnabled ?: false)
            return held!!
        }
        set(value) {
            held = value
        }

    /** Test hook: while true every call fails like a lost connection. */
    @Volatile
    var offline = false

    /** Every change that reached the "server". */
    val changes = ArrayList<ProfileChange>()

    override suspend fun me(): ProfileMe {
        gate()
        return current
    }

    override suspend fun update(change: ProfileChange): ProfileMe {
        gate()
        if (change.name != null && ProfileValidation.name(change.name) != null) throw ApiException(ApiErrorCode.VALIDATION_FAILED, 422, field = "name")
        if (change.locale != null && ProfileValidation.locale(change.locale) != null) throw ApiException(ApiErrorCode.VALIDATION_FAILED, 422, field = "locale")
        if (change.timezone != null && ProfileValidation.timezone(change.timezone) != null) throw ApiException(ApiErrorCode.VALIDATION_FAILED, 422, field = "timezone")
        changes += change
        current = current.copy(
            name = change.name?.trim() ?: current.name,
            locale = change.locale ?: current.locale,
            timezone = change.timezone ?: current.timezone,
        )
        return current
    }

    /** The personal rules of each company (they belong to a company, like `user_rules.org_id`). Each starts like the M5 mockup. */
    val rulesByCompany = HashMap<String, NotificationRules>()

    fun rulesOf(companyId: String): NotificationRules = rulesByCompany.getOrPut(companyId) { MOCKUP_RULES }

    /** Every rules document that reached the "server", with the company it went to. */
    val ruleWrites = ArrayList<Pair<String, NotificationRules>>()

    /** The link the fake answers; null: 503 `unavailable` (no shared bot, so the demo never opens a real Telegram chat). */
    var telegramUrl: String? = null

    override suspend fun notificationRules(companyId: String): NotificationRules {
        gate()
        return rulesOf(companyId)
    }

    override suspend fun putNotificationRules(companyId: String, rules: NotificationRules, idempotencyKey: String): NotificationRules {
        gate()
        if (idempotencyKey.isBlank()) throw ApiException(ApiErrorCode.VALIDATION_FAILED, 422)
        if (!valid(rules)) throw ApiException(ApiErrorCode.VALIDATION_FAILED, 422, field = "rules")
        ruleWrites += companyId to rules
        // An absent recovery keeps the stored one (T-392).
        val stored = NotificationRules(rules.rules, rules.recovery ?: rulesOf(companyId).recovery)
        rulesByCompany[companyId] = stored
        return stored
    }

    override suspend fun telegramLink(): TelegramLink {
        gate()
        val url = telegramUrl ?: throw ApiException(ApiErrorCode.UNAVAILABLE, 503)
        return TelegramLinks.from(ApiTelegramLink(url, "2026-12-22T10:10:00Z"))
    }

    /** The checks of the contract and of Q-52 (`PERSONAL_RULE_LIMITS`: at most 10 steps, delays up to one hour). */
    private fun valid(doc: NotificationRules): Boolean =
        doc.rules.size <= NotificationRulesWire.MAX_RULES && doc.rules.all { r ->
            r.severity in setOf("critical", "warning") &&
                r.steps.size in 1..NotificationRulesWire.MAX_STEPS &&
                r.steps.all { it.channel in setOf("push", "telegram", "email") && it.delaySeconds in 0..3600 } &&
                (r.quietHours == null || (CLOCK.matches(r.quietHours.from) && CLOCK.matches(r.quietHours.to)))
        }

    private suspend fun gate() {
        if (latencyMillis > 0) delay(latencyMillis)
        if (offline) throw ApiException(ApiErrorCode.NETWORK)
    }

    private companion object {
        val CLOCK = Regex("^([01][0-9]|2[0-3]):[0-5][0-9]$")

        val MOCKUP_RULES = NotificationRules(
            rules = listOf(
                UserRule("critical", listOf(RuleStep("push", 0), RuleStep("telegram", 60)), null, onlyOnShift = true),
                UserRule("warning", listOf(RuleStep("push", 0)), null, onlyOnShift = true),
            ),
            recovery = false,
        )
    }
}
