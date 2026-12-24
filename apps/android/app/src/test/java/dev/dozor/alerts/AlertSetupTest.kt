package dev.dozor.alerts

import dev.dozor.core.FakeTransport
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.Region
import dev.dozor.core.reply
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** D5 readiness, `critical_allowed`, device registration, and the store of spent tokens. */
class AlertSetupTest {
    private val ready = DeviceAlertState(
        notificationsEnabled = true,
        criticalChannelEnabled = true,
        criticalBypassesDnd = true,
        canFullScreen = true,
        batteryOptimized = false,
    )

    @Test
    fun aReadyPhoneHasNothingToFixAndAllowsCritical() {
        assertTrue(AlertReadiness.issues(ready).isEmpty())
        assertTrue(AlertReadiness.criticalAllowed(ready))
    }

    @Test
    fun notificationsOffHidesEverythingElse() {
        val s = ready.copy(notificationsEnabled = false, criticalBypassesDnd = false, batteryOptimized = true)
        assertEquals(listOf(SetupIssue.NOTIFICATIONS_OFF), AlertReadiness.issues(s))
        assertFalse(AlertReadiness.criticalAllowed(s))
    }

    @Test
    fun theIssuesComeInTheOrderOfTheCard() {
        val s = ready.copy(criticalBypassesDnd = false, canFullScreen = false, batteryOptimized = true)
        assertEquals(listOf(SetupIssue.NO_DND_BYPASS, SetupIssue.NO_FULL_SCREEN, SetupIssue.BATTERY_OPTIMIZED), AlertReadiness.issues(s))
        assertFalse(AlertReadiness.criticalAllowed(s))
    }

    @Test
    fun aMutedCriticalChannelIsOneIssueAndNotCritical() {
        val s = ready.copy(criticalChannelEnabled = false)
        assertEquals(listOf(SetupIssue.CRITICAL_CHANNEL_OFF), AlertReadiness.issues(s))
        assertFalse(AlertReadiness.criticalAllowed(s))
    }

    @Test
    fun withoutFullScreenAPhoneStillRingsThroughDnd() {
        assertTrue(AlertReadiness.criticalAllowed(ready.copy(canFullScreen = false)))
    }

    // ---- registration ----

    @Test
    fun theRegistrationBodyIsTheStrictContract() = runBlocking {
        val t = FakeTransport { reply(201, """{"id":"d","platform":"android","critical_allowed":true,"last_seen_at":null}""") }
        val api = ApiClient(config = { ApiConfig.forRegion(Region.EU) }, transport = t, accessToken = { "acc" })
        HttpDeviceRegistrar(api).register(RegisterDeviceBody.of(" fcm-token ", criticalAllowed = true)!!)
        val r = t.requests.single()
        assertEquals("https://app.dozor.run/api/v1/me/devices", r.url)
        assertEquals("""{"platform":"android","push_token":"fcm-token","critical_allowed":true}""", r.body)
        assertEquals("Bearer acc", r.headers["Authorization"])
        assertNull(RegisterDeviceBody.of("  ", true))
        assertNull(RegisterDeviceBody.of("x".repeat(4097), true))
        assertFalse(RegisterDeviceBody.of("fcm-token", false).toString().contains("fcm-token"))
    }

    @Test
    fun registrationIsRepeatedOnlyWhenSomethingChanged() {
        val o = "https://app.dozor.run"
        val sent = RegistrationPolicy.Sent("u-1", o, HashedSpentTokens.hash("t"), criticalAllowed = true, ownerSinceMillis = 100)
        assertFalse(RegistrationPolicy.needed(null, o, "t", true, null))
        assertFalse(RegistrationPolicy.needed("u-1", null, "t", true, null))
        assertFalse(RegistrationPolicy.needed("u-1", o, null, true, null))
        assertFalse(RegistrationPolicy.needed("u-1", o, " ", true, null))
        assertTrue(RegistrationPolicy.needed("u-1", o, "t", true, null))
        assertFalse(RegistrationPolicy.needed("u-1", o, "t", true, sent))
        assertTrue(RegistrationPolicy.needed("u-2", o, "t", true, sent))
        assertTrue(RegistrationPolicy.needed("u-1", "https://other.example.test", "t", true, sent))
        assertTrue(RegistrationPolicy.needed("u-1", o, "t2", true, sent))
        assertTrue(RegistrationPolicy.needed("u-1", o, "t", false, sent))
    }

    @Test
    fun theOwnerTimeMovesOnlyWithANewAccountOrOrigin() {
        val o = "https://app.dozor.run"
        val first = RegistrationPolicy.accepted("u-1", o, "t", true, lastSent = null, nowMillis = 100)
        assertEquals(DeviceOwner("u-1", o, 100), first.owner)
        // same owner: a new push token or critical_allowed keeps the time, so earlier pages of this owner stay answerable
        val again = RegistrationPolicy.accepted("u-1", o, "t2", false, lastSent = first, nowMillis = 500)
        assertEquals(100L, again.ownerSinceMillis)
        assertEquals(HashedSpentTokens.hash("t2"), again.tokenHash)
        assertEquals(500L, RegistrationPolicy.accepted("u-2", o, "t2", false, lastSent = again, nowMillis = 500).ownerSinceMillis)
        assertEquals(700L, RegistrationPolicy.accepted("u-1", "https://other.example.test", "t2", false, lastSent = again, nowMillis = 700).ownerSinceMillis)
    }

    // ---- spent tokens ----

    @Test
    fun onlyHashesAreKeptBoundedAndNewestLast() {
        var saved: List<String> = emptyList()
        val s = HashedSpentTokens(max = 3, save = { saved = it })
        for (i in 1..5) s.add("dz_ack_$i")
        assertEquals(3, saved.size)
        assertFalse(s.contains("dz_ack_1"))
        assertTrue(s.contains("dz_ack_5"))
        assertEquals(HashedSpentTokens.hash("dz_ack_5"), saved.last())
        assertFalse(saved.any { it.contains("dz_ack") })
        s.add("dz_ack_3") // moves to the end, no duplicate
        assertEquals(listOf("4", "5", "3").map { HashedSpentTokens.hash("dz_ack_$it") }, saved)
    }

    @Test
    fun theStoreIsReadOnceAndJunkIsIgnored() {
        var loads = 0
        val good = HashedSpentTokens.hash("dz_ack_x")
        val s = HashedSpentTokens(load = { loads++; listOf("junk", good, "") })
        assertTrue(s.contains("dz_ack_x"))
        assertFalse(s.contains("junk"))
        assertTrue(s.contains("dz_ack_x"))
        assertEquals(1, loads)
        s.clear()
        assertFalse(s.contains("dz_ack_x"))
    }

    @Test
    fun addIfAbsentIsTrueOnlyOnce() {
        val s = HashedSpentTokens()
        assertTrue(s.addIfAbsent("dz_ack_a"))
        assertFalse(s.addIfAbsent("dz_ack_a"))
        assertTrue(s.contains("dz_ack_a"))
        assertTrue(s.addIfAbsent("dz_ack_b"))
    }

    @Test
    fun theHashIsSha256Hex() {
        assertEquals("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", HashedSpentTokens.hash(""))
    }
}

/** "Open this incident" from an alert: only a plain id gets through, the number only when it fits the top bar. */
class IncidentLinksTest {
    private val id = "11111111-1111-4111-8111-111111111111"

    @Test
    fun aPlainIdIsAcceptedAndLowerCased() {
        assertEquals(IncidentLink(id, 147), IncidentLinks.parse(id.uppercase(), 147))
    }

    @Test
    fun anythingElseIsRefused() {
        assertNull(IncidentLinks.parse(null, 1))
        assertNull(IncidentLinks.parse("", 1))
        assertNull(IncidentLinks.parse("../me", 1))
        assertNull(IncidentLinks.parse("$id/ack", 1))
    }

    @Test
    fun aNumberThatDoesNotFitIsUnknown() {
        assertEquals(0, IncidentLinks.parse(id, 0)!!.number)
        assertEquals(0, IncidentLinks.parse(id, -5)!!.number)
        assertEquals(0, IncidentLinks.parse(id, 9_999_999_999)!!.number)
        assertEquals(Int.MAX_VALUE, IncidentLinks.parse(id, Int.MAX_VALUE.toLong())!!.number)
    }
}
