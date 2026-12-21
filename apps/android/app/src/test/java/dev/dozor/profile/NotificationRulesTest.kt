package dev.dozor.profile

import dev.dozor.core.FakeTransport
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.Region
import dev.dozor.core.company.CompanyRoutes
import dev.dozor.core.reply
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class NotificationRulesTest {
    private fun parse(text: String): JsonElement = Json.parseToJsonElement(text)

    private fun decode(text: String) = NotificationRulesWire.decode(parse(text))

    private fun assertMalformed(text: String) {
        try {
            decode(text)
            fail("read: $text")
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.MALFORMED_RESPONSE, e.code)
        }
    }

    private val mockup = NotificationRules(
        rules = listOf(
            UserRule("critical", listOf(RuleStep("push", 0), RuleStep("telegram", 60)), null, onlyOnShift = true),
            UserRule("warning", listOf(RuleStep("push", 0)), null, onlyOnShift = true),
        ),
        recovery = false,
    )

    // ---- wire ----

    @Test
    fun aRulesAnswerIsReadWithEveryField() {
        val doc = decode(
            """{"rules":[{"severity":"warning","steps":[{"channel":"push","delay_s":0},{"channel":"email","delay_s":600}],
               "quiet_hours":{"from":"22:00","to":"07:30","timezone":"Europe/Moscow"},"only_on_shift":true,"future":1}],
               "recovery":true,"other":"x"}""",
        )
        assertEquals(
            NotificationRules(
                listOf(UserRule("warning", listOf(RuleStep("push", 0), RuleStep("email", 600)), QuietHours("22:00", "07:30", "Europe/Moscow"), true)),
                recovery = true,
            ),
            doc,
        )
    }

    @Test
    fun anAnswerWithoutRecoveryHidesTheSwitch() {
        val doc = decode("""{"rules":[]}""")
        assertNull(doc.recovery)
        assertNull(NotificationSwitchMapping.states(doc).recovery)
        assertNull(decode("""{"rules":[],"recovery":null}""").recovery)
    }

    @Test
    fun anythingThatCannotBeReadFaithfullyFailsTheWholeAnswer() {
        // A PUT replaces everything: a rule the app skipped would be deleted on the next switch.
        assertMalformed("""[]""")
        assertMalformed("""{}""")
        assertMalformed("""{"rules":{}}""")
        assertMalformed("""{"rules":[],"recovery":"yes"}""")
        assertMalformed("""{"rules":[],"recovery":1}""")
        assertMalformed("""{"rules":[{"severity":"warning","quiet_hours":null,"only_on_shift":false}]}""")
        assertMalformed("""{"rules":[{"severity":"warning","steps":[],"quiet_hours":null,"only_on_shift":false}]}""")
        assertMalformed("""{"rules":[{"steps":[{"channel":"push","delay_s":0}]}]}""")
        assertMalformed("""{"rules":[{"severity":"Warning!","steps":[{"channel":"push","delay_s":0}]}]}""")
        assertMalformed("""{"rules":[{"severity":"warning","steps":[{"channel":"push","delay_s":-1}]}]}""")
        assertMalformed("""{"rules":[{"severity":"warning","steps":[{"channel":"push","delay_s":86401}]}]}""")
        assertMalformed("""{"rules":[{"severity":"warning","steps":[{"channel":"push","delay_s":"0"}]}]}""")
        assertMalformed("""{"rules":[{"severity":"warning","steps":[{"channel":"push","delay_s":1.5}]}]}""")
        assertMalformed("""{"rules":[{"severity":"warning","steps":[{"channel":"push","delay_s":0}],"quiet_hours":{"from":"24:00","to":"08:00"}}]}""")
        assertMalformed("""{"rules":[{"severity":"warning","steps":[{"channel":"push","delay_s":0}],"quiet_hours":"00-08"}]}""")
        assertMalformed("""{"rules":[{"severity":"warning","steps":[{"channel":"push","delay_s":0}],"only_on_shift":"true"}]}""")
    }

    @Test
    fun boundsAreExactlyTheContracts() {
        val step = """{"channel":"push","delay_s":86400}"""
        val rule = """{"severity":"warning","steps":[${List(10) { step }.joinToString(",")}],"quiet_hours":null,"only_on_shift":false}"""
        assertEquals(10, decode("""{"rules":[${List(10) { rule }.joinToString(",")}]}""").rules.size)
        assertMalformed("""{"rules":[${List(11) { rule }.joinToString(",")}]}""")
        val elevenSteps = """{"severity":"warning","steps":[${List(11) { step }.joinToString(",")}]}"""
        assertMalformed("""{"rules":[$elevenSteps]}""")
    }

    @Test
    fun theBodyHasExactlyTheKeysOfTheContract() {
        val body = NotificationRulesWire.encode(
            NotificationRules(
                listOf(
                    UserRule("critical", listOf(RuleStep("push", 0)), null, false),
                    UserRule("warning", listOf(RuleStep("email", 300)), QuietHours("00:00", "08:00", null), true),
                ),
                recovery = null,
            ),
        )
        assertEquals(
            """{"rules":[{"severity":"critical","steps":[{"channel":"push","delay_s":0}],"quiet_hours":null,"only_on_shift":false},""" +
                """{"severity":"warning","steps":[{"channel":"email","delay_s":300}],"quiet_hours":{"from":"00:00","to":"08:00"},"only_on_shift":true}]}""",
            body.toString(),
        )
        assertEquals("""{"rules":[],"recovery":true}""", NotificationRulesWire.encode(NotificationRules(emptyList(), true)).toString())
    }

    @Test
    fun whatIsReadIsWrittenBackUnchanged() {
        val text = """{"rules":[{"severity":"critical","steps":[{"channel":"push","delay_s":0},{"channel":"telegram","delay_s":60}],"quiet_hours":null,"only_on_shift":true},""" +
            """{"severity":"warning","steps":[{"channel":"push","delay_s":0}],"quiet_hours":{"from":"23:00","to":"07:00","timezone":"Asia/Tokyo"},"only_on_shift":false}],"recovery":false}"""
        assertEquals(parse(text), NotificationRulesWire.encode(decode(text)))
    }

    // ---- the M5 mapping (iOS parity) ----

    @Test
    fun theMockupDocumentShowsTheMockupSwitches() {
        val s = NotificationSwitchMapping.states(mockup)
        assertTrue(s.critical)
        assertTrue(s.warning)
        assertTrue(s.onlyOnShift)
        assertFalse(s.quietHours)
        assertEquals(false, s.recovery)
        assertEquals("00:00", s.quietFrom)
        assertEquals("08:00", s.quietTo)
    }

    @Test
    fun aSeverityIsOnWhenItHasARule() {
        val off = NotificationSwitchMapping.apply(mockup, NotificationSwitch.WARNING, false, "UTC")
        assertEquals(listOf("critical"), off.rules.map { it.severity })
        assertFalse(NotificationSwitchMapping.states(off).warning)
        // On again: push at once, the shift flag of the others.
        val on = NotificationSwitchMapping.apply(off, NotificationSwitch.WARNING, true, "UTC")
        assertEquals(UserRule("warning", listOf(RuleStep("push", 0)), null, true), on.rules.last())
    }

    @Test
    fun offThenOnGivesTheOldStepsBack() {
        val critical = mockup.rules.first()
        val off = NotificationSwitchMapping.apply(mockup, NotificationSwitch.CRITICAL, false, "UTC")
        val on = NotificationSwitchMapping.apply(off, NotificationSwitch.CRITICAL, true, "UTC", restoring = critical)
        assertEquals(critical.steps, on.rules.single { it.severity == "critical" }.steps)
        // A rule of another severity is never used for restoring.
        val wrong = NotificationSwitchMapping.apply(off, NotificationSwitch.CRITICAL, true, "UTC", restoring = mockup.rules.last().copy(steps = listOf(RuleStep("email", 5))))
        assertEquals(listOf(RuleStep("push", 0)), wrong.rules.single { it.severity == "critical" }.steps)
    }

    @Test
    fun aNewNonCriticalRuleTakesTheQuietHoursOfTheOthersButCriticalNever() {
        val quiet = QuietHours("00:00", "08:00", "Europe/Moscow")
        val doc = NotificationRules(listOf(UserRule("warning", listOf(RuleStep("push", 0)), quiet, false)), null)
        val withCritical = NotificationSwitchMapping.apply(doc, NotificationSwitch.CRITICAL, true, "UTC")
        assertNull(withCritical.rules.single { it.severity == "critical" }.quietHours)
        val onlyCritical = NotificationSwitchMapping.apply(withCritical, NotificationSwitch.WARNING, false, "UTC")
        val back = NotificationSwitchMapping.apply(onlyCritical, NotificationSwitch.WARNING, true, "UTC", restoring = doc.rules.single())
        assertEquals(quiet, back.rules.single { it.severity == "warning" }.quietHours)
    }

    @Test
    fun quietHoursApplyToEverythingButCriticalInTheProfileZone() {
        val on = NotificationSwitchMapping.apply(mockup, NotificationSwitch.QUIET_HOURS, true, "Asia/Yekaterinburg")
        assertNull(on.rules.single { it.severity == "critical" }.quietHours)
        assertEquals(QuietHours("00:00", "08:00", "Asia/Yekaterinburg"), on.rules.single { it.severity == "warning" }.quietHours)
        assertTrue(NotificationSwitchMapping.states(on).quietHours)
        val off = NotificationSwitchMapping.apply(on, NotificationSwitch.QUIET_HOURS, false, "UTC")
        assertEquals(mockup, off)
    }

    @Test
    fun quietHoursWithOnlyCriticalChangeNothing() {
        val doc = NotificationRules(listOf(mockup.rules.first()), null)
        assertSame(doc, NotificationSwitchMapping.apply(doc, NotificationSwitch.QUIET_HOURS, true, "UTC"))
        assertFalse(NotificationSwitchMapping.states(doc).quietHoursApplicable)
        assertFalse(NotificationSwitchMapping.states(doc).quietHours)
    }

    @Test
    fun theQuietSwitchShowsTheSharedWindow() {
        val doc = mockup.copy(rules = mockup.rules.map { if (it.severity == "warning") it.copy(quietHours = QuietHours("22:30", "07:00", null)) else it })
        val s = NotificationSwitchMapping.states(doc)
        assertTrue(s.quietHours)
        assertEquals("22:30–07:00", RulesText.window(s.quietFrom, s.quietTo))
        assertEquals("00–08", RulesText.window("00:00", "08:00"))
    }

    @Test
    fun onlyOnShiftIsOnWhenEveryRuleHasIt() {
        val mixed = mockup.copy(rules = listOf(mockup.rules[0], mockup.rules[1].copy(onlyOnShift = false)))
        assertFalse(NotificationSwitchMapping.states(mixed).onlyOnShift)
        val on = NotificationSwitchMapping.apply(mixed, NotificationSwitch.ONLY_ON_SHIFT, true, "UTC")
        assertTrue(on.rules.all { it.onlyOnShift })
        val empty = NotificationRules(emptyList(), null)
        assertFalse(NotificationSwitchMapping.states(empty).onlyOnShift)
        assertSame(empty, NotificationSwitchMapping.apply(empty, NotificationSwitch.ONLY_ON_SHIFT, true, "UTC"))
    }

    @Test
    fun recoveryIsSetOnlyOnAServerThatReportsIt() {
        val on = NotificationSwitchMapping.apply(mockup, NotificationSwitch.RECOVERY, true, "UTC")
        assertEquals(true, on.recovery)
        assertEquals(mockup.rules, on.rules)
        val old = mockup.copy(recovery = null)
        assertSame(old, NotificationSwitchMapping.apply(old, NotificationSwitch.RECOVERY, true, "UTC"))
    }

    @Test
    fun noRoomForAnotherRuleAtTheContractLimit() {
        val full = NotificationRules(List(10) { mockup.rules[1] }, null)
        assertSame(full, NotificationSwitchMapping.apply(full, NotificationSwitch.CRITICAL, true, "UTC"))
    }

    // ---- the editor (what the view model does with the switches) ----

    private val companyA = "c0ffee00-0000-4000-8000-00000000000a"

    private fun loaded(doc: NotificationRules = mockup, generation: Long = 7) = RulesEditor.loaded(RulesState(), doc, companyA, generation)

    private fun toggle(state: RulesState, switch: NotificationSwitch, on: Boolean, generation: Long = 7) =
        RulesEditor.toggle(state, switch, on, "UTC", generation)

    @Test
    fun aSwitchMovesAtOnceAndSendsTheBodyWithoutRecovery() {
        val (state, put) = toggle(loaded(), NotificationSwitch.WARNING, false)
        assertEquals(NotificationSwitch.WARNING, state.saving)
        assertFalse(state.switches!!.warning)
        assertEquals(listOf("critical"), put!!.body.rules.map { it.severity })
        // The recovery key goes out only with its own switch (absent = the stored choice is kept).
        assertNull(put.body.recovery)
        assertEquals(mockup.rules.last(), state.removed["warning"])
    }

    @Test
    fun thePutGoesToTheCompanyAndGenerationTheDocumentWasReadIn() {
        val (_, put) = toggle(loaded(), NotificationSwitch.WARNING, false)
        assertEquals(companyA, put!!.companyId)
        assertEquals(7L, put.generation)
    }

    @Test
    fun aDocumentOfAnOlderScopeSendsNothing() {
        // The company (or session) moved after the document was read: a tap in that window must not replace the rules of the new
        // company with the old one's.
        val state = loaded(generation = 7)
        val (same, put) = toggle(state, NotificationSwitch.WARNING, false, generation = 8)
        assertNull(put)
        assertSame(state, same)
    }

    @Test
    fun theRecoverySwitchSendsTheRecoveryKey() {
        val (_, put) = toggle(loaded(), NotificationSwitch.RECOVERY, true)
        assertEquals(true, put!!.body.recovery)
    }

    @Test
    fun oneSaveAtATime() {
        val (saving, _) = toggle(loaded(), NotificationSwitch.WARNING, false)
        val (same, put) = toggle(saving, NotificationSwitch.CRITICAL, false)
        assertSame(saving, same)
        assertNull(put)
        assertNull(toggle(RulesState(), NotificationSwitch.CRITICAL, false).second)
        assertNull(toggle(RulesEditor.loading(loaded()), NotificationSwitch.CRITICAL, false).second)
    }

    @Test
    fun aRefusalPutsTheSwitchBackAndSaysWhy() {
        val (saving, _) = toggle(loaded(), NotificationSwitch.WARNING, false)
        val failed = RulesEditor.saveRefused(saving, ApiErrorCode.VALIDATION_FAILED)
        assertEquals(mockup, failed.doc)
        assertTrue(failed.switches!!.warning)
        assertNull(failed.saving)
        assertEquals(ApiErrorCode.VALIDATION_FAILED, failed.error)
        assertTrue(failed.errorOfSave)
    }

    @Test
    fun onlyAnAnswered4xxIsADefiniteRefusal() {
        assertTrue(RulesEditor.isRefusal(ApiException(ApiErrorCode.VALIDATION_FAILED, 422)))
        assertTrue(RulesEditor.isRefusal(ApiException(ApiErrorCode.FORBIDDEN, 403)))
        assertTrue(RulesEditor.isRefusal(ApiException(ApiErrorCode.NOT_FOUND, 404)))
        assertTrue(RulesEditor.isRefusal(ApiException(ApiErrorCode.RATE_LIMITED, 429)))
        assertTrue(RulesEditor.isRefusal(ApiException(ApiErrorCode.CONFLICT, 409)))
        // No answer, or an answer that does not say "not applied": the change may be stored.
        for (unknown in listOf(
            ApiException(ApiErrorCode.NETWORK),
            ApiException(ApiErrorCode.TIMEOUT),
            ApiException(ApiErrorCode.RESPONSE_TOO_LARGE),
            ApiException(ApiErrorCode.MALFORMED_RESPONSE, 200),
            ApiException(ApiErrorCode.MALFORMED_RESPONSE),
            ApiException(ApiErrorCode.INTERNAL, 500),
            ApiException(ApiErrorCode.UNAVAILABLE, 503),
            ApiException(ApiErrorCode.UNKNOWN, 408),
            ApiException(ApiErrorCode.IDEMPOTENCY_IN_PROGRESS, 409),
            ApiException(ApiErrorCode.UNKNOWN, 302),
        )) {
            assertFalse(unknown.message, RulesEditor.isRefusal(unknown))
        }
    }

    @Test
    fun anUnknownOutcomeTrustsNeitherDocumentAndReadsAgain() {
        val (saving, _) = toggle(loaded(), NotificationSwitch.WARNING, false)
        val unknown = RulesEditor.saveUnknown(saving)
        // Neither the old value (it may be stored) nor the new one (it may not): the switches hide until the GET answers.
        assertNull(unknown.doc)
        assertNull(unknown.confirmed)
        assertNull(unknown.switches)
        assertNull(unknown.saving)
        assertTrue(unknown.loading)
        assertEquals(RulesNotice.MAYBE_SAVED, unknown.notice)
        assertNull(toggle(unknown, NotificationSwitch.WARNING, true).second)
        // The re-read is what the next switch is built on; the notice stays to explain the refresh.
        val stored = NotificationRules(listOf(mockup.rules.first()), recovery = false)
        val reread = RulesEditor.loaded(unknown, stored, companyA, 7)
        assertEquals(stored, reread.doc)
        assertEquals(RulesNotice.MAYBE_SAVED, reread.notice)
        assertFalse(reread.switches!!.warning)
        // A failed re-read leaves no document at all (a retry is offered), and its error is a load error.
        val failed = RulesEditor.loadFailed(unknown, ApiErrorCode.NETWORK)
        assertNull(failed.doc)
        assertFalse(failed.errorOfSave)
        assertNull(toggle(failed, NotificationSwitch.WARNING, true).second)
        // The next switch clears the notice.
        val (next, _) = toggle(reread, NotificationSwitch.WARNING, true)
        assertNull(next.notice)
    }

    @Test
    fun theServersAnswerIsWhatStays() {
        val (saving, _) = toggle(loaded(), NotificationSwitch.WARNING, false)
        val stored = NotificationRules(listOf(mockup.rules.first()), recovery = true)
        val saved = RulesEditor.saved(saving, stored)
        assertEquals(stored, saved.doc)
        assertEquals(stored, saved.confirmed)
        assertNull(saved.saving)
    }

    @Test
    fun aSwitchThatCannotMoveSaysWhyAndSendsNothing() {
        val onlyCritical = loaded(NotificationRules(listOf(mockup.rules.first()), null))
        val (quiet, put) = toggle(onlyCritical, NotificationSwitch.QUIET_HOURS, true)
        assertNull(put)
        assertEquals(RulesHint.QUIET_NEEDS_A_RULE, quiet.hint)
        val (shift, _) = toggle(loaded(NotificationRules(emptyList(), null)), NotificationSwitch.ONLY_ON_SHIFT, true)
        assertEquals(RulesHint.SHIFT_NEEDS_A_RULE, shift.hint)
        val (limit, _) = toggle(loaded(NotificationRules(List(10) { mockup.rules[1] }, null)), NotificationSwitch.CRITICAL, true)
        assertEquals(RulesHint.RULE_LIMIT, limit.hint)
        // The same value again is not a problem: no hint, nothing sent.
        val (same, none) = toggle(loaded(), NotificationSwitch.CRITICAL, true)
        assertNull(same.hint)
        assertNull(none)
    }

    @Test
    fun offOnInTheEditorRestoresTheSteps() {
        val (off, _) = toggle(loaded(), NotificationSwitch.CRITICAL, false)
        val confirmed = RulesEditor.saved(off, off.doc!!)
        val (on, put) = toggle(confirmed, NotificationSwitch.CRITICAL, true)
        assertEquals(mockup.rules.first().steps, put!!.body.rules.single { it.severity == "critical" }.steps)
        assertEquals(NotificationSwitch.CRITICAL, on.saving)
    }

    // ---- HTTP ----

    /** The client of the app: its "current company" is B (a switch is under way). */
    private fun api(t: FakeTransport, current: String? = "c0ffee00-0000-4000-8000-00000000000b") = ApiClient(
        config = { ApiConfig.forRegion(Region.RU) },
        transport = t,
        accessToken = { "tok" },
        company = { current },
    )

    @Test
    fun rulesAreReadAndReplacedForTheNamedCompanyNotTheCurrentOne() = runBlocking {
        val t = FakeTransport { reply(200, """{"rules":[],"recovery":false}""") }
        val source = HttpProfileSource(api(t))
        assertEquals(NotificationRules(emptyList(), false), source.notificationRules(companyA))
        source.putNotificationRules(companyA, NotificationRules(emptyList(), null), "key-1")
        val (get, put) = t.requests
        assertEquals("GET", get.method)
        assertEquals("https://ru.dozor.dev/api/v1/me/notification-rules", get.url)
        assertEquals(companyA, get.headers[CompanyRoutes.HEADER])
        assertEquals("PUT", put.method)
        assertEquals("""{"rules":[]}""", put.body)
        assertEquals("key-1", put.headers["Idempotency-Key"])
        assertEquals(companyA, put.headers[CompanyRoutes.HEADER])
        // Even with no current company at all the call names its own.
        HttpProfileSource(api(t, current = null)).putNotificationRules(companyA, NotificationRules(emptyList(), null), "key-2")
        assertEquals(companyA, t.requests.last().headers[CompanyRoutes.HEADER])
    }

    @Test
    fun aGarbledRulesAnswerIsAnError() {
        val t = FakeTransport { reply(200, """{"rules":[{"severity":"warning"}]}""") }
        try {
            runBlocking { HttpProfileSource(api(t)).notificationRules(companyA) }
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.MALFORMED_RESPONSE, e.code)
        }
    }

    @Test
    fun theTelegramLinkIsAnAccountRouteAndIsChecked() = runBlocking {
        val good = "https://t.me/dozor_bot?start=abc-DEF_123"
        val t = FakeTransport { reply(200, """{"url":"$good","expires_at":"2026-12-22T10:10:00Z"}""") }
        val link = HttpProfileSource(api(t)).telegramLink()
        assertEquals(good, link.url)
        val r = t.requests.single()
        assertEquals("POST", r.method)
        assertEquals("https://ru.dozor.dev/api/v1/me/telegram/link", r.url)
        assertNull(r.headers[CompanyRoutes.HEADER])
        assertNull(r.body)
        assertFalse(link.toString().contains("abc"))
    }

    @Test
    fun aTelegramLinkToAnywhereElseIsRefused() {
        val t = FakeTransport { reply(200, """{"url":"https://evil.test/?start=abc","expires_at":"2026-12-22T10:10:00Z"}""") }
        try {
            runBlocking { HttpProfileSource(api(t)).telegramLink() }
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.MALFORMED_RESPONSE, e.code)
        }
    }
}
