package dev.dozor.alerts

import dev.dozor.incidents.Severity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Which channel, importance, full-screen and buttons a push gets (D1, D2, D5). */
class AlertRoutingTest {
    private fun push(
        severity: Severity = Severity.CRITICAL,
        event: String = "critical",
        token: String? = "dz_ack_x",
        criticalChannel: Boolean = true,
        id: String = "11111111-1111-4111-8111-111111111111",
    ) = IncidentPush(id, 147, severity, "t", "", null, token, event, "a", "b", criticalChannel, null)

    @Test
    fun aCriticalPageRingsThroughDndFullScreenWithTheThreeButtons() {
        val plan = AlertRouting.plan(push())
        assertEquals(AlertChannel.CRITICAL, plan.channel)
        assertEquals(Importance.HIGH, plan.channel.importance)
        assertTrue(plan.channel.bypassDnd)
        assertTrue(plan.fullScreen)
        assertEquals(listOf(AlertAction.ACK, AlertAction.ESCALATE, AlertAction.SNOOZE), plan.actions)
        assertTrue(plan.publicOnLockScreen)
    }

    @Test
    fun theServerDecidesWhatIsCriticalTheAppNeverPromotes() {
        val plan = AlertRouting.plan(push(criticalChannel = false))
        assertEquals(AlertChannel.WARNINGS, plan.channel)
        assertFalse(plan.fullScreen)
        assertFalse(plan.publicOnLockScreen)
    }

    @Test
    fun aWarningIsAnOrdinaryNotificationWithButtons() {
        val plan = AlertRouting.plan(push(severity = Severity.WARNING, event = "warning", criticalChannel = false))
        assertEquals(AlertChannel.WARNINGS, plan.channel)
        assertEquals(Importance.DEFAULT, plan.channel.importance)
        assertFalse(plan.fullScreen)
        assertEquals(3, plan.actions.size)
    }

    @Test
    fun anEscalationToMeIsLoudButDoesNotBypassDnd() {
        val plan = AlertRouting.plan(push(severity = Severity.WARNING, event = "escalation", criticalChannel = false))
        assertEquals(AlertChannel.ESCALATIONS, plan.channel)
        assertEquals(Importance.HIGH, plan.channel.importance)
        assertFalse(plan.channel.bypassDnd)
        assertFalse(plan.fullScreen)
    }

    @Test
    fun aRecoveryIsQuietAndHasNoButtonsEvenIfMislabelled() {
        val plan = AlertRouting.plan(push(event = "recovery", token = null, criticalChannel = true))
        assertEquals(AlertChannel.RECOVERY, plan.channel)
        assertEquals(Importance.LOW, plan.channel.importance)
        assertFalse(plan.fullScreen)
        assertTrue(plan.actions.isEmpty())
    }

    @Test
    fun withoutATokenThereAreNoButtons() {
        assertTrue(AlertRouting.plan(push(token = null)).actions.isEmpty())
    }

    @Test
    fun aNoticeIsAnOrdinaryNotificationWithoutButtons() {
        val plan = AlertRouting.plan(NoticePush(Severity.CRITICAL, "round_invalid", "t", "b"))
        assertEquals(AlertChannel.WARNINGS, plan.channel)
        assertFalse(plan.fullScreen)
        assertTrue(plan.actions.isEmpty())
        assertEquals(0, plan.notificationId % 2)
    }

    @Test
    fun aShiftReminderGoesToTheShiftRemindersChannelWithoutButtons() {
        // The worker's FCM data of a shift reminder (notifier/oncall texts.ts + push/payload.ts fcmMessage): a notice, no incident.
        val wire = mapOf(
            "severity" to "warning",
            "recipient" to "aaaaaaaa-0000-4000-8000-000000000001",
            "event" to "shift_reminder",
            "alert_title" to "Смена через 24 ч",
            "alert_body" to "Основная линия · пн 09:00",
        )
        val push = PushParser.parse(wire)
        assertTrue(push is NoticePush)
        val plan = AlertRouting.plan(push!!)
        assertEquals(AlertChannel.SHIFT_REMINDERS, plan.channel)
        assertFalse(plan.fullScreen)
        assertTrue(plan.actions.isEmpty())
        assertFalse(plan.publicOnLockScreen)
        assertEquals(AlertRouting.noticeId("shift_reminder"), plan.notificationId)
        // the recipient guard still applies: another account's reminder is only the sign-in notice
        assertEquals(PageIntake.SIGN_IN_NOTICE, PageIntake.of(push, "bbbbbbbb-0000-4000-8000-000000000002", HashedSpentTokens()))
        assertEquals(PageIntake.SHOW, PageIntake.of(push, "aaaaaaaa-0000-4000-8000-000000000001", HashedSpentTokens()))
        // other notices stay ordinary
        assertEquals(AlertChannel.WARNINGS, AlertRouting.plan(NoticePush(Severity.WARNING, "digest", "t", "b")).channel)
        assertEquals(AlertChannel.WARNINGS, AlertRouting.plan(NoticePush(Severity.WARNING, "shift_reminder_x", "t", "b")).channel)
    }

    @Test
    fun oneNotificationPerIncidentAndNeverTheIdOfANotice() {
        val a = AlertRouting.plan(push()).notificationId
        assertEquals(a, AlertRouting.plan(push(event = "recovery", token = null)).notificationId)
        assertEquals(a, AlertRouting.incidentId("11111111-1111-4111-8111-111111111111".uppercase()))
        assertEquals(1, a % 2)
        assertTrue(a > 0)
        assertNotEquals(a, AlertRouting.plan(push(id = "33333333-3333-4333-8333-333333333333")).notificationId)
        for (s in listOf("", "x", "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")) {
            assertTrue(AlertRouting.incidentId(s) > 0)
            assertTrue(AlertRouting.noticeId(s) >= 0)
        }
    }

    @Test
    fun theChannelsMatchD5AndTheWire() {
        // the local channel id is not the wire value: "critical" on the wire only selects the channel
        assertEquals("critical_v1", AlertChannel.CRITICAL.id)
        assertNotEquals(PushKeys.CRITICAL_CHANNEL, AlertChannel.CRITICAL.id)
        assertEquals(AlertChannel.entries.size, AlertChannel.entries.map { it.id }.toSet().size)
        assertEquals(listOf(AlertChannel.CRITICAL), AlertChannel.entries.filter { it.bypassDnd })
        assertEquals(5, AlertChannel.entries.size)
    }

    @Test
    fun snoozeIsTheTenMinutesOfD1() {
        assertEquals(10, AlertRouting.SNOOZE_MINUTES)
    }
}
