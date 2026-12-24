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

    private val push = listOf(RuleStep("push", 0))

    @Test
    fun offKeepsAPushOnlyRuleAndNeverDeletesIt() {
        // Q-133: no rule means every verified contact at once (T-221 interim), so "off" must not delete the rule.
        val off = NotificationSwitchMapping.apply(mockup, NotificationSwitch.CRITICAL, false, "UTC")
        assertEquals(listOf("critical", "warning"), off.rules.map { it.severity })
        // Exactly one step, push at once; the shift flag and quiet hours of the rule stay (they only make it quieter).
        assertEquals(UserRule("critical", push, null, true), off.rules.first())
        assertEquals(mockup.rules.last(), off.rules.last())
        assertFalse(NotificationSwitchMapping.states(off, setOf("critical")).critical)
        val quiet = QuietHours("22:00", "07:00", "Europe/Moscow")
        val warning = NotificationRules(listOf(UserRule("warning", listOf(RuleStep("email", 60), RuleStep("telegram", 300)), quiet, false)), null)
        assertEquals(UserRule("warning", push, quiet, false), NotificationSwitchMapping.apply(warning, NotificationSwitch.WARNING, false, "UTC").rules.single())
    }

    @Test
    fun offWithoutARuleAddsThePushOnlyRuleWithTheFlagsOfTheOthers() {
        val quiet = QuietHours("00:00", "08:00", "Europe/Moscow")
        val onlyWarning = NotificationRules(listOf(UserRule("warning", listOf(RuleStep("email", 0)), quiet, true)), false)
        val criticalOff = NotificationSwitchMapping.apply(onlyWarning, NotificationSwitch.CRITICAL, false, "UTC")
        // Never quiet hours for Critical.
        assertEquals(UserRule("critical", push, null, true), criticalOff.rules.last())
        val onlyCritical = NotificationRules(listOf(UserRule("critical", listOf(RuleStep("email", 0)), null, false)), null)
        assertEquals(UserRule("warning", push, null, false), NotificationSwitchMapping.apply(onlyCritical, NotificationSwitch.WARNING, false, "UTC").rules.last())
        // A new Warning rule takes the quiet hours of another non-critical rule (a severity this release does not know).
        val other = NotificationRules(listOf(UserRule("critical", listOf(RuleStep("email", 0)), null, true), UserRule("info", listOf(RuleStep("email", 0)), quiet, true)), null)
        assertEquals(UserRule("warning", push, quiet, true), NotificationSwitchMapping.apply(other, NotificationSwitch.WARNING, false, "UTC").rules.last())
        // Nobody had a rule: push only, no shift flag, no quiet hours.
        val empty = NotificationRules(emptyList(), null)
        assertEquals(listOf(UserRule("warning", push, null, false)), NotificationSwitchMapping.apply(empty, NotificationSwitch.WARNING, false, "UTC").rules)
    }

    @Test
    fun offOnAPushOnlyRuleChangesNothing() {
        assertSame(mockup, NotificationSwitchMapping.apply(mockup, NotificationSwitch.WARNING, false, "UTC"))
    }

    @Test
    fun noRuleShowsOnBecauseItIsTheLoudestState() {
        val empty = NotificationRules(emptyList(), null)
        val s = NotificationSwitchMapping.states(empty, setOf("critical", "warning"))
        assertTrue(s.critical)
        assertTrue(s.warning)
        // On without a rule: already on, nothing changes (no rule is added, none is removed).
        assertSame(empty, NotificationSwitchMapping.apply(empty, NotificationSwitch.CRITICAL, true, "UTC", BeforeOff(null)))
    }

    @Test
    fun onlyAPushOnlyRuleThatOffCreatedShowsOff() {
        // The mockup's own Warning rule is push-only: read from the server it is a rule like any other and shows on.
        assertTrue(NotificationSwitchMapping.states(mockup).warning)
        assertFalse(NotificationSwitchMapping.states(mockup, setOf("warning")).warning)
        // A mark on a rule that is not push-only (changed elsewhere) does not turn it off.
        assertTrue(NotificationSwitchMapping.states(mockup, setOf("critical")).critical)
        // Every rule of the severity must be push-only.
        val mixed = NotificationRules(listOf(UserRule("warning", push, null, false), UserRule("warning", listOf(RuleStep("email", 0)), null, false)), null)
        assertTrue(NotificationSwitchMapping.states(mixed, setOf("warning")).warning)
        // A push step with a delay is not the off rule.
        val later = NotificationRules(listOf(UserRule("warning", listOf(RuleStep("push", 1)), null, false)), null)
        assertTrue(NotificationSwitchMapping.states(later, setOf("warning")).warning)
        assertEquals(mapOf("warning" to BeforeOff(null)), NotificationSwitchMapping.stillOff(mapOf("warning" to BeforeOff(null), "critical" to BeforeOff(null)), mockup))
    }

    @Test
    fun offThenOnGivesTheOldStepsBack() {
        val critical = mockup.rules.first()
        val off = NotificationSwitchMapping.apply(mockup, NotificationSwitch.CRITICAL, false, "UTC")
        val on = NotificationSwitchMapping.apply(off, NotificationSwitch.CRITICAL, true, "UTC", BeforeOff(critical))
        assertEquals(mockup, on)
        // The flags follow their own switches meanwhile: only the steps come back.
        val shiftOff = NotificationSwitchMapping.apply(off, NotificationSwitch.ONLY_ON_SHIFT, false, "UTC")
        val back = NotificationSwitchMapping.apply(shiftOff, NotificationSwitch.CRITICAL, true, "UTC", BeforeOff(critical))
        assertEquals(UserRule("critical", critical.steps, null, false), back.rules.first())
        // A rule of another severity is never used for restoring.
        val wrong = NotificationSwitchMapping.apply(off, NotificationSwitch.CRITICAL, true, "UTC", BeforeOff(mockup.rules.last().copy(steps = listOf(RuleStep("email", 5)))))
        assertSame(off, wrong)
    }

    @Test
    fun offThenOnWithoutARuleBeforeRemovesItAgain() {
        val onlyCritical = NotificationRules(listOf(mockup.rules.first()), null)
        val off = NotificationSwitchMapping.apply(onlyCritical, NotificationSwitch.WARNING, false, "UTC")
        assertEquals(2, off.rules.size)
        assertEquals(onlyCritical, NotificationSwitchMapping.apply(off, NotificationSwitch.WARNING, true, "UTC", BeforeOff(null)))
    }

    @Test
    fun onWithoutKnownStepsUsesTheDefaultWhichThePushOnlyRuleAlreadyIs() {
        // A push-only rule read as it is (another session, iOS, the web): the default for "on" is push at once, nothing to send.
        assertSame(mockup, NotificationSwitchMapping.apply(mockup, NotificationSwitch.WARNING, true, "UTC"))
        // Never more than the rule was: a "before" that is push-only itself changes nothing either.
        assertSame(mockup, NotificationSwitchMapping.apply(mockup, NotificationSwitch.WARNING, true, "UTC", BeforeOff(mockup.rules.last())))
        // A rule that is not push-only is on already: "on" never touches it.
        assertSame(mockup, NotificationSwitchMapping.apply(mockup, NotificationSwitch.CRITICAL, true, "UTC", BeforeOff(null)))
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
    fun noRoomForThePushOnlyRuleAtTheContractLimit() {
        val full = NotificationRules(List(10) { mockup.rules[1] }, null)
        assertSame(full, NotificationSwitchMapping.apply(full, NotificationSwitch.CRITICAL, false, "UTC"))
        // One below the limit there is room.
        val nine = NotificationRules(List(9) { mockup.rules[1] }, null)
        assertEquals(10, NotificationSwitchMapping.apply(nine, NotificationSwitch.CRITICAL, false, "UTC").rules.size)
    }

    // ---- the editor (what the view model does with the switches) ----

    private val companyA = "c0ffee00-0000-4000-8000-00000000000a"

    private fun loaded(doc: NotificationRules = mockup, generation: Long = 7) = RulesEditor.loaded(RulesState(), doc, companyA, generation)

    private fun toggle(state: RulesState, switch: NotificationSwitch, on: Boolean, generation: Long = 7) =
        RulesEditor.toggle(state, switch, on, "UTC", generation)

    @Test
    fun aSwitchMovesAtOnceAndSendsTheBodyWithoutRecovery() {
        val (state, put) = toggle(loaded(), NotificationSwitch.CRITICAL, false)
        assertEquals(NotificationSwitch.CRITICAL, state.saving)
        assertFalse(state.switches!!.critical)
        assertEquals(listOf(UserRule("critical", listOf(RuleStep("push", 0)), null, true), mockup.rules.last()), put!!.body.rules)
        // The recovery key goes out only with its own switch (absent = the stored choice is kept).
        assertNull(put.body.recovery)
        assertEquals(BeforeOff(mockup.rules.first()), state.switchedOff["critical"])
        // The body on the wire: one push step, nothing deleted.
        assertEquals(
            """{"rules":[{"severity":"critical","steps":[{"channel":"push","delay_s":0}],"quiet_hours":null,"only_on_shift":true},""" +
                """{"severity":"warning","steps":[{"channel":"push","delay_s":0}],"quiet_hours":null,"only_on_shift":true}]}""",
            NotificationRulesWire.encode(put.body).toString(),
        )
    }

    @Test
    fun offOnTheEditorWithoutARuleWritesOneAndOnRemovesItAgain() {
        val start = loaded(NotificationRules(listOf(mockup.rules.first()), false))
        assertTrue(start.switches!!.warning)
        val (off, put) = toggle(start, NotificationSwitch.WARNING, false)
        assertEquals(UserRule("warning", listOf(RuleStep("push", 0)), null, true), put!!.body.rules.last())
        assertEquals(BeforeOff(null), off.switchedOff["warning"])
        val stored = RulesEditor.saved(off, put.body.copy(recovery = false))
        assertFalse(stored.switches!!.warning)
        val (on, back) = toggle(stored, NotificationSwitch.WARNING, true)
        assertEquals(listOf(mockup.rules.first()), back!!.body.rules)
        assertTrue(on.switches!!.warning)
        assertTrue(on.switchedOff.isEmpty())
    }

    @Test
    fun aPushOnlyRuleReadAsItIsMovesTheSwitchWithoutSending() {
        // The mockup's Warning is push-only already: "off" has nothing to write, the switch just shows off.
        val (off, put) = toggle(loaded(), NotificationSwitch.WARNING, false)
        assertNull(put)
        assertNull(off.saving)
        assertFalse(off.switches!!.warning)
        assertEquals(mockup, off.doc)
        // "On" knows no other steps than the rule itself: the default for "on" is push at once, nothing to send either.
        val (on, none) = toggle(off, NotificationSwitch.WARNING, true)
        assertNull(none)
        assertTrue(on.switches!!.warning)
        // A refused save of another switch keeps the mark (it was confirmed with the document).
        val (saving, _) = toggle(off, NotificationSwitch.CRITICAL, false)
        val refused = RulesEditor.saveRefused(saving, ApiErrorCode.VALIDATION_FAILED)
        assertFalse(refused.switches!!.warning)
        assertTrue(refused.switches!!.critical)
    }

    @Test
    fun aMarkGoesWhenTheRuleWasChangedElsewhere() {
        val (off, put) = toggle(loaded(), NotificationSwitch.CRITICAL, false)
        val saved = RulesEditor.saved(off, put!!.body.copy(recovery = false))
        assertFalse(saved.switches!!.critical)
        // The web editor gave Critical a telegram step meanwhile: the next read shows on, and "on" sends nothing.
        val elsewhere = mockup.copy(rules = listOf(UserRule("critical", listOf(RuleStep("telegram", 0)), null, true), mockup.rules.last()))
        val reread = RulesEditor.loaded(RulesEditor.loading(saved), elsewhere, companyA, 7)
        assertTrue(reread.switches!!.critical)
        assertTrue(reread.switchedOff.isEmpty())
        // Pushed back to push-only elsewhere: read as it is, so it shows on (no marker in the contract).
        val again = RulesEditor.loaded(reread, mockup.copy(rules = listOf(UserRule("critical", listOf(RuleStep("push", 0)), null, true), mockup.rules.last())), companyA, 7)
        assertTrue(again.switches!!.critical)
    }

    @Test
    fun thePutGoesToTheCompanyAndGenerationTheDocumentWasReadIn() {
        val (_, put) = toggle(loaded(), NotificationSwitch.CRITICAL, false)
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
        val (saving, first) = toggle(loaded(), NotificationSwitch.CRITICAL, false)
        assertTrue(first != null)
        val (same, put) = toggle(saving, NotificationSwitch.ONLY_ON_SHIFT, false)
        assertSame(saving, same)
        assertNull(put)
        assertNull(toggle(RulesState(), NotificationSwitch.CRITICAL, false).second)
        assertNull(toggle(RulesEditor.loading(loaded()), NotificationSwitch.CRITICAL, false).second)
    }

    @Test
    fun aRefusalPutsTheSwitchBackAndSaysWhy() {
        val (saving, _) = toggle(loaded(), NotificationSwitch.CRITICAL, false)
        val failed = RulesEditor.saveRefused(saving, ApiErrorCode.VALIDATION_FAILED)
        assertEquals(mockup, failed.doc)
        assertTrue(failed.switches!!.critical)
        assertTrue(failed.switchedOff.isEmpty())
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
        val (saving, sent) = toggle(loaded(), NotificationSwitch.CRITICAL, false)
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
        val stored = sent!!.body.copy(recovery = false)
        val reread = RulesEditor.loaded(unknown, stored, companyA, 7)
        assertEquals(stored, reread.doc)
        assertEquals(RulesNotice.MAYBE_SAVED, reread.notice)
        // The "off" was stored: it shows off, and "on" still knows the old steps.
        assertFalse(reread.switches!!.critical)
        assertEquals(mockup.rules.first().steps, toggle(reread, NotificationSwitch.CRITICAL, true).second!!.body.rules.first().steps)
        // It was not stored: the rule as it was, on.
        val notStored = RulesEditor.loaded(unknown, mockup, companyA, 7)
        assertTrue(notStored.switches!!.critical)
        assertTrue(notStored.switchedOff.isEmpty())
        // A failed re-read leaves no document at all (a retry is offered), and its error is a load error.
        val failed = RulesEditor.loadFailed(unknown, ApiErrorCode.NETWORK)
        assertNull(failed.doc)
        assertFalse(failed.errorOfSave)
        assertNull(toggle(failed, NotificationSwitch.WARNING, true).second)
        // The next switch clears the notice.
        val (next, _) = toggle(reread, NotificationSwitch.CRITICAL, true)
        assertNull(next.notice)
    }

    @Test
    fun anOnWithAnUnknownOutcomeStaysOffWhenItWasNotStored() {
        val (off, put) = toggle(loaded(), NotificationSwitch.CRITICAL, false)
        val saved = RulesEditor.saved(off, put!!.body.copy(recovery = false))
        val (on, _) = toggle(saved, NotificationSwitch.CRITICAL, true)
        val unknown = RulesEditor.saveUnknown(on)
        // Not stored: still the push-only rule "off" wrote, still off, and "on" still knows the old steps.
        val notStored = RulesEditor.loaded(unknown, saved.doc!!, companyA, 7)
        assertFalse(notStored.switches!!.critical)
        assertEquals(BeforeOff(mockup.rules.first()), notStored.switchedOff["critical"])
        // Stored: the old steps are back, on.
        val stored = RulesEditor.loaded(unknown, mockup, companyA, 7)
        assertTrue(stored.switches!!.critical)
        assertTrue(stored.switchedOff.isEmpty())
    }

    @Test
    fun aNewScopeForgetsTheMarks() {
        // The view model resets to RulesState() on a scope change; a fresh state has no marks, so nothing of the old company shows off.
        val (off, _) = toggle(loaded(), NotificationSwitch.WARNING, false)
        assertFalse(off.switches!!.warning)
        assertTrue(RulesEditor.loaded(RulesState(), mockup, companyA, 8).switches!!.warning)
    }

    @Test
    fun theServersAnswerIsWhatStays() {
        val (saving, _) = toggle(loaded(), NotificationSwitch.CRITICAL, false)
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
        val (limit, nothing) = toggle(loaded(NotificationRules(List(10) { mockup.rules[1] }, null)), NotificationSwitch.CRITICAL, false)
        assertNull(nothing)
        assertEquals(RulesHint.RULE_LIMIT, limit.hint)
        // No room means no "off": the switch stays on (it still gets every contact) and nothing is marked.
        assertTrue(limit.switches!!.critical)
        assertTrue(limit.switchedOff.isEmpty())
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
        assertEquals("https://app.dozor.run/api/v1/me/notification-rules", get.url)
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
        assertEquals("https://app.dozor.run/api/v1/me/telegram/link", r.url)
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
