package dev.dozor.profile

import dev.dozor.alerts.DeviceAlertState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TelegramAndTestAlertTest {

    // ---- Telegram link ----

    @Test
    fun onlyTheExactTelegramShapeIsAccepted() {
        assertNotNull(TelegramLinks.accept("https://t.me/dozor_bot?start=abc"))
        assertNotNull(TelegramLinks.accept("https://t.me/DozorBot?start=" + "a".repeat(100)))
        for (bad in listOf(
            "",
            "http://t.me/dozor_bot?start=abc",
            "https://t.me/dozor_bot",
            "https://t.me/dozor_bot?start=",
            "https://t.me/dozor_bot?start=abc&x=1",
            "https://t.me/dozor_bot?start=abc#frag",
            "https://t.me/dozor_bot/x?start=abc",
            "https://t.me:443/dozor_bot?start=abc",
            "https://user@t.me/dozor_bot?start=abc",
            "https://t.me.evil.test/dozor_bot?start=abc",
            "https://evil.test/t.me/dozor_bot?start=abc",
            "tg://resolve?domain=dozor_bot&start=abc",
            "https://t.me/dozor_bot?start=" + "a".repeat(101),
            "https://t.me/dozor bot?start=abc",
            "https://t.me/dozor_bot?start=abc\n",
            " https://t.me/dozor_bot?start=abc",
            "HTTPS://t.me/dozor_bot?start=abc",
        )) {
            assertNull(bad, TelegramLinks.accept(bad))
        }
    }

    @Test
    fun theNameAndCodeBoundsAreExact() {
        val longest = "https://t.me/" + "b".repeat(64) + "?start=" + "a".repeat(100)
        assertNotNull(TelegramLinks.accept(longest))
        assertTrue(longest.length <= TelegramLinks.MAX_LENGTH)
        assertNull(TelegramLinks.accept("https://t.me/" + "b".repeat(65) + "?start=abc"))
        assertNull(TelegramLinks.accept("x".repeat(TelegramLinks.MAX_LENGTH + 1)))
    }

    @Test
    fun aLinkNeverPrintsItsCode() {
        val link = TelegramLinks.accept("https://t.me/dozor_bot?start=secret-code")!!
        assertFalse(link.toString().contains("secret"))
        assertFalse(ApiTelegramLink("https://t.me/dozor_bot?start=secret-code", "x").toString().contains("secret"))
        assertFalse(ProfileState.of(ProfileMe("u", "e@x.test", null, "ru", "UTC", null)).copy(telegramOpen = link).toString().contains("secret"))
    }

    // ---- M8 ----

    @Test
    fun theCountdownRoundsUpAndStopsAtZero() {
        val start = TestAlertLogic.start(1_000)
        assertEquals(11_000, start.firesAt)
        assertEquals(10, TestAlertLogic.secondsLeft(start.firesAt, 1_000))
        assertEquals(10, TestAlertLogic.secondsLeft(start.firesAt, 1_001))
        assertEquals(1, TestAlertLogic.secondsLeft(start.firesAt, 10_999))
        assertEquals(0, TestAlertLogic.secondsLeft(start.firesAt, 11_000))
        assertEquals(0, TestAlertLogic.secondsLeft(start.firesAt, 50_000))
        // A clock that went back never shows more than the delay.
        assertEquals(10, TestAlertLogic.secondsLeft(start.firesAt, -5_000))
    }

    @Test
    fun theAlertIsDueExactlyAtItsTime() {
        val counting = TestAlertLogic.start(0)
        assertFalse(TestAlertLogic.due(counting, 9_999))
        assertTrue(TestAlertLogic.due(counting, 10_000))
        assertFalse(TestAlertLogic.due(TestAlertPhase.Delivered, 99_999))
        assertFalse(TestAlertLogic.due(TestAlertPhase.Idle, 99_999))
    }

    private fun device(notifications: Boolean = true, channel: Boolean = true, dnd: Boolean = true) =
        DeviceAlertState(notifications, channel, dnd, canFullScreen = true, batteryOptimized = false)

    @Test
    fun aPhoneThatWouldNotShowTheTestFailsItHonestly() {
        assertNull(TestAlertLogic.blocker(device()))
        // Without the Do Not Disturb bypass the test still runs: that is exactly what it shows the person.
        assertNull(TestAlertLogic.blocker(device(dnd = false)))
        assertEquals(TestAlertFailure.NOTIFICATIONS_OFF, TestAlertLogic.blocker(device(notifications = false, channel = false)))
        assertEquals(TestAlertFailure.CHANNEL_OFF, TestAlertLogic.blocker(device(channel = false)))
    }

    @Test
    fun theChecklistFollowsWhatWasSeen() {
        fun states(locked: Boolean, dnd: Boolean, phase: TestAlertPhase) = TestAlertLogic.steps(locked, dnd, phase).map { it.state }
        val p = TestAlertStep.State.PENDING
        val d = TestAlertStep.State.DONE
        assertEquals(listOf(p, p, p), states(false, false, TestAlertPhase.Idle))
        assertEquals(listOf(d, d, TestAlertStep.State.ACTIVE), states(true, true, TestAlertLogic.start(0)))
        assertEquals(listOf(d, p, d), states(true, false, TestAlertPhase.Delivered))
        assertEquals(listOf(p, p, TestAlertStep.State.FAILED), states(false, false, TestAlertPhase.Failed(TestAlertFailure.CHANNEL_OFF)))
        assertEquals(
            listOf(TestAlertStep.Kind.LOCKED, TestAlertStep.Kind.DND, TestAlertStep.Kind.ALERT),
            TestAlertLogic.steps(false, false, TestAlertPhase.Idle).map { it.kind },
        )
    }

    @Test
    fun theStateShowsTheSecondsOfItsPhase() {
        assertEquals(10, TestAlertState().secondsLeft)
        assertEquals(3, TestAlertState(TestAlertPhase.Counting(10_000), now = 7_500).secondsLeft)
        assertEquals(0, TestAlertState(TestAlertPhase.Delivered, now = 0).secondsLeft)
    }
}
