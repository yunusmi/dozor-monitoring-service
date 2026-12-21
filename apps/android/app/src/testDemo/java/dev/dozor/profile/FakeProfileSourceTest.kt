package dev.dozor.profile

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class FakeProfileSourceTest {
    private var current = ProfileMe("u-1", "a@b.test", "Anna", "ru", "Europe/Moscow", null)
    private val source = FakeProfileSource({ current })

    @Test
    fun aChangeIsKeptAndTheOtherFieldsStay() = runBlocking {
        val me = source.update(ProfileChange(timezone = "Asia/Yekaterinburg"))
        assertEquals("Asia/Yekaterinburg", me.timezone)
        assertEquals("Anna", me.name)
        assertEquals("Asia/Yekaterinburg", source.me().timezone)
        assertEquals(false, source.me().mfaEnabled)
    }

    @Test
    fun theSameRulesAsTheContractApply() {
        for (bad in listOf(ProfileChange(name = " "), ProfileChange(locale = "de"), ProfileChange(timezone = "Mars/Base"))) {
            try {
                runBlocking { source.update(bad) }
                fail("accepted: $bad")
            } catch (e: ApiException) {
                assertEquals(ApiErrorCode.VALIDATION_FAILED, e.code)
            }
        }
        assertTrue(source.changes.isEmpty())
    }

    @Test
    fun theDemoRulesAreTheMockupsAndAPutReplacesThem() = runBlocking {
        val s = NotificationSwitchMapping.states(source.notificationRules("A"))
        assertTrue(s.critical && s.warning && s.onlyOnShift && !s.quietHours)
        assertEquals(false, s.recovery)
        val next = NotificationSwitchMapping.apply(source.notificationRules("A"), NotificationSwitch.QUIET_HOURS, true, "Europe/Moscow")
        val stored = source.putNotificationRules("A", next.copy(recovery = null), "k-1")
        // An absent recovery keeps the stored one (T-392).
        assertEquals(false, stored.recovery)
        assertTrue(NotificationSwitchMapping.states(source.notificationRules("A")).quietHours)
        assertEquals(listOf("A"), source.ruleWrites.map { it.first })
        // Another company keeps its own rules.
        assertFalse(NotificationSwitchMapping.states(source.notificationRules("B")).quietHours)
    }

    @Test
    fun theFakeRefusesWhatTheServerRefuses() {
        val bad = listOf(
            NotificationRules(listOf(UserRule("info", listOf(RuleStep("push", 0)), null, false)), null),
            NotificationRules(listOf(UserRule("warning", emptyList(), null, false)), null),
            NotificationRules(listOf(UserRule("warning", listOf(RuleStep("sms", 0)), null, false)), null),
            NotificationRules(listOf(UserRule("warning", listOf(RuleStep("push", 3601)), null, false)), null),
            NotificationRules(listOf(UserRule("warning", listOf(RuleStep("push", 0)), QuietHours("25:00", "08:00", null), false)), null),
        )
        for (doc in bad) {
            try {
                runBlocking { source.putNotificationRules("A", doc, "k") }
                fail("accepted: $doc")
            } catch (e: ApiException) {
                assertEquals(ApiErrorCode.VALIDATION_FAILED, e.code)
            }
        }
        assertTrue(source.ruleWrites.isEmpty())
    }

    @Test
    fun theDemoHasNoTelegramBotUnlessOneIsSet() {
        try {
            runBlocking { source.telegramLink() }
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.UNAVAILABLE, e.code)
        }
        source.telegramUrl = "https://t.me/dozor_demo_bot?start=demo"
        assertEquals("https://t.me/dozor_demo_bot?start=demo", runBlocking { source.telegramLink() }.url)
        source.telegramUrl = "https://example.test/?start=demo"
        try {
            runBlocking { source.telegramLink() }
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.MALFORMED_RESPONSE, e.code)
        }
    }

    @Test
    fun offlineFailsEveryCall() {
        source.offline = true
        for (call in listOf<suspend () -> Unit>(
            { source.notificationRules("A") },
            { source.putNotificationRules("A", NotificationRules(emptyList(), null), "k") },
            { source.telegramLink() },
        )) {
            try {
                runBlocking { call() }
                fail()
            } catch (e: ApiException) {
                assertEquals(ApiErrorCode.NETWORK, e.code)
            }
        }
    }

    @Test
    fun anotherPersonStartsFromTheirOwnData() = runBlocking {
        source.update(ProfileChange(name = "Changed"))
        current = ProfileMe("u-2", "b@b.test", "Boris", "en", "UTC", null)
        assertEquals("Boris", source.me().name)
    }
}
