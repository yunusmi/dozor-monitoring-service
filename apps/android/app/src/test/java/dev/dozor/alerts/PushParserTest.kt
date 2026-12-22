package dev.dozor.alerts

import dev.dozor.incidents.Iso
import dev.dozor.incidents.Severity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The FCM data message of the worker (notifier/push/payload.ts fcmMessage) to the app's push. */
class PushParserTest {
    private val id = "11111111-1111-4111-8111-111111111111"
    private val env = "22222222-2222-4222-8222-222222222222"

    private fun critical(extra: Map<String, String> = emptyMap()) = mapOf(
        "incident_id" to id,
        "number" to "147",
        "severity" to "critical",
        "title" to "gateway не отвечает",
        "env_id" to env,
        "escalate_at" to "2026-12-05T03:16:53.000Z",
        "action_token" to "dz_ack_abcDEF123_-x",
        "event" to "critical",
        "alert_title" to "КРИТИЧНО · gateway",
        "alert_body" to "/push-api/health → 503 из 3 регионов.\nВероятно, квота FCM.",
        "channel" to "critical",
    ) + extra

    @Test
    fun aCriticalPageIsReadWhole() {
        val p = PushParser.parse(critical()) as IncidentPush
        assertEquals(id, p.incidentId)
        assertEquals(147L, p.number)
        assertEquals(Severity.CRITICAL, p.severity)
        assertEquals("gateway не отвечает", p.title)
        assertEquals(env, p.envId)
        assertEquals(Iso.parseMillis("2026-12-05T03:16:53.000Z"), p.escalateAtMillis)
        assertEquals("dz_ack_abcDEF123_-x", p.actionToken)
        assertEquals("critical", p.event)
        assertTrue(p.criticalChannel)
        assertEquals("/push-api/health → 503 из 3 регионов.\nВероятно, квота FCM.", p.alertBody)
        assertNull(p.escalationLevel)
    }

    @Test
    fun theIdIsLowerCasedAndUnknownKeysAreIgnored() {
        val p = PushParser.parse(critical(mapOf("incident_id" to id.uppercase(), "from_the_future" to "1"))) as IncidentPush
        assertEquals(id, p.incidentId)
    }

    @Test
    fun aRecoveryNeverActsAndNeverTakesTheCriticalChannel() {
        val p = PushParser.parse(critical(mapOf("event" to "recovery"))) as IncidentPush
        assertNull(p.actionToken)
        assertFalse(p.criticalChannel)
    }

    @Test
    fun aPageWithoutATokenHasNothingToPress() {
        val p = PushParser.parse(critical() - "action_token") as IncidentPush
        assertNull(p.actionToken)
    }

    @Test
    fun aTokenThatCouldBreakAHeaderOrIsNotOursIsDropped() {
        for (bad in listOf("dz_ack_abc\r\nX-Evil: 1", "dz_ack_a b", "Bearer dz_ack_abc", "dz_rt_abc", "dz_ack_", "dz_ack_" + "a".repeat(506))) {
            val p = PushParser.parse(critical(mapOf("action_token" to bad))) as IncidentPush
            assertNull(bad, p.actionToken)
        }
        val longest = "dz_ack_" + "a".repeat(505)
        assertEquals(longest, (PushParser.parse(critical(mapOf("action_token" to longest))) as IncidentPush).actionToken)
    }

    @Test
    fun aBrokenIncidentPartBecomesANoticeSoThePageStillArrives() {
        for (bad in listOf(mapOf("incident_id" to "../../me"), mapOf("number" to "0"), mapOf("number" to "12345678901"), mapOf("number" to "-1"))) {
            val p = PushParser.parse(critical(bad))
            assertTrue(bad.toString(), p is NoticePush)
            assertEquals("КРИТИЧНО · gateway", p!!.alertTitle)
        }
    }

    @Test
    fun aPageWithoutAnIncidentIsANotice() {
        val p = PushParser.parse(mapOf("severity" to "critical", "event" to "round_invalid", "alert_title" to "Некого будить", "alert_body" to "Политика пуста"))
        assertEquals(NoticePush(Severity.CRITICAL, "round_invalid", "Некого будить", "Политика пуста"), p)
    }

    @Test
    fun aMessageWithNothingToShowIsNotOurs() {
        assertNull(PushParser.parse(emptyMap()))
        assertNull(PushParser.parse(mapOf("severity" to "warning", "event" to "warning")))
    }

    @Test
    fun anUnknownSeverityCountsAsCriticalAndAMissingEventIsDerived() {
        val p = PushParser.parse(critical(mapOf("severity" to "catastrophic")) - "event") as IncidentPush
        assertEquals(Severity.CRITICAL, p.severity)
        assertEquals("critical", p.event)
        val w = PushParser.parse(critical(mapOf("severity" to "warning", "event" to "BAD EVENT")) - "channel") as IncidentPush
        assertEquals("warning", w.event)
    }

    @Test
    fun theEscalationLevelIsReadWhenAServerSendsIt() {
        assertEquals(3, (PushParser.parse(critical(mapOf("escalation_level" to "3"))) as IncidentPush).escalationLevel)
        assertNull((PushParser.parse(critical(mapOf("escalation_level" to "-1"))) as IncidentPush).escalationLevel)
        assertNull((PushParser.parse(critical(mapOf("escalation_level" to "x"))) as IncidentPush).escalationLevel)
    }

    @Test
    fun controlAndBidiCharactersBecomeSpacesAndTextsAreBounded() {
        val p = PushParser.parse(critical(mapOf("title" to "a‮b\u0007c", "alert_body" to "x⁦y\nz"))) as IncidentPush
        assertEquals("a b c", p.title)
        assertEquals("x y\nz", p.alertBody)
        assertEquals(PushParser.TITLE_MAX, (PushParser.parse(critical(mapOf("title" to "я".repeat(500)))) as IncidentPush).title.length)
    }

    @Test
    fun clippingNeverSplitsASurrogatePair() {
        val s = "ab" + "🔴" // 🔴 is two UTF-16 units
        assertEquals("ab", PushParser.clean(s, 3))
        assertEquals(s, PushParser.clean(s, 4))
        assertEquals("", PushParser.clean(null, 10))
    }

    @Test
    fun thePushSurvivesTheTripThroughOurOwnExtras() {
        val p = PushParser.parse(critical(mapOf("escalation_level" to "2"))) as IncidentPush
        assertEquals(p, PushParser.parse(PushParser.toData(p)))
        val plain = PushParser.parse(critical() - "action_token" - "escalate_at" - "channel") as IncidentPush
        assertEquals(plain, PushParser.parse(PushParser.toData(plain)))
    }

    @Test
    fun theReceiveTimeIsStampedHereAndNeverTakenFromTheWire() {
        val p = PushParser.parseIncoming(critical(mapOf("dz_received_at" to "1")), nowMillis = 5_000) as IncidentPush
        assertEquals(5_000L, p.receivedAtMillis)
        assertEquals(5_000L, ActionTarget.of(p).receivedAtMillis)
        // and it survives our own extras
        assertEquals(5_000L, (PushParser.parse(PushParser.toData(p)) as IncidentPush).receivedAtMillis)
        assertNull((PushParser.parse(critical()) as IncidentPush).receivedAtMillis)
        assertNull(PushParser.parseIncoming(emptyMap(), 5_000))
    }

    @Test
    fun theCompanyOfThePageIsReadAsAnIdOnly() {
        val org = "33333333-3333-4333-8333-333333333333"
        assertEquals(org, (PushParser.parse(critical(mapOf("org_id" to org))) as IncidentPush).org)
        assertEquals(org, (PushParser.parse(critical(mapOf("org_id" to org.uppercase()))) as IncidentPush).org)
        // a page of a server before T-415
        assertNull((PushParser.parse(critical()) as IncidentPush).org)
        // anything but an id is no company: the session then uses the one chosen in the app
        for (bad in listOf("", "acme", "Acme Corp", " $org", "$org ", "$org\r\nX-Evil: 1", org.replace("-", ""), "${org}0", "x".repeat(5000))) {
            assertNull(bad, (PushParser.parse(critical(mapOf("org_id" to bad))) as IncidentPush).org)
        }
    }

    @Test
    fun theCompanySurvivesTheTripThroughOurOwnExtras() {
        val org = "33333333-3333-4333-8333-333333333333"
        val p = PushParser.parseIncoming(critical(mapOf("org_id" to org)), nowMillis = 5_000) as IncidentPush
        val back = PushParser.parse(PushParser.toData(p)) as IncidentPush
        assertEquals(p, back)
        assertEquals(org, ActionTarget.of(back).org)
        // no company: none is written, none comes back
        val none = PushParser.parse(critical()) as IncidentPush
        assertFalse(PushParser.toData(none).containsKey("org_id"))
        assertNull((PushParser.parse(PushParser.toData(none)) as IncidentPush).org)
    }

    @Test
    fun theTokenIsNeverPrinted() {
        val p = PushParser.parse(critical()) as IncidentPush
        assertFalse(p.toString().contains("dz_ack_"))
        assertFalse(ActionTarget.of(p).toString().contains("dz_ack_"))
    }
}
