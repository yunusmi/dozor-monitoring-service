package dev.dozor.alerts

import android.content.ContextWrapper
import android.content.SharedPreferences
import dev.dozor.incidents.ActionOutcome
import dev.dozor.incidents.Severity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** T-373: what the FCM service hands to the alerts package (FcmBridge), and the token on its way to POST /me/devices. */
class FcmBridgeTest {
    private val id = "11111111-1111-4111-8111-111111111111"
    private val env = "22222222-2222-4222-8222-222222222222"
    private val actionToken = "dz_ack_abcDEF123_-x"
    private val sender = "123456789012"
    private val now = 1_766_000_000_000L
    private val fcmToken = "fA1b2C3d4E5:APA91bHUN-x_y.zEXAMPLETOKEN0123456789"

    private fun page(extra: Map<String, String> = emptyMap()) = mapOf(
        "incident_id" to id,
        "number" to "147",
        "severity" to "critical",
        "title" to "gateway не отвечает",
        "env_id" to env,
        "escalate_at" to "2026-12-05T03:16:53.000Z",
        "action_token" to actionToken,
        "recipient" to "33333333-3333-4333-8333-333333333333",
        "event" to "critical",
        "alert_title" to "КРИТИЧНО · gateway",
        "alert_body" to "/push-api/health → 503 из 3 регионов.",
        "channel" to "critical",
    ) + extra

    private class RecordingSink : PushSink {
        val pages = mutableListOf<AlertPush>()
        val tokens = mutableListOf<String>()
        override fun onPage(push: AlertPush) {
            pages += push
        }

        override fun onNewPushToken(token: String) {
            tokens += token
        }
    }

    private val sink = RecordingSink()
    private val logs = mutableListOf<String>()
    private val bridge = FcmBridge(sink, clock = { now }, log = { logs += it })

    // ---- pages ----

    @Test
    fun aCriticalPageReachesTheAlertsPackageParsedAndStamped() {
        assertEquals(PushOutcome.SHOWN, bridge.onMessage(sender, page()))
        val p = sink.pages.single() as IncidentPush
        assertEquals(id, p.incidentId)
        assertEquals(147L, p.number)
        assertEquals(Severity.CRITICAL, p.severity)
        assertEquals(env, p.envId)
        assertEquals(actionToken, p.actionToken)
        assertTrue(p.criticalChannel)
        assertEquals("КРИТИЧНО · gateway", p.alertTitle)
        assertEquals(now, p.receivedAtMillis)
        assertEquals(listOf("push shown"), logs)
    }

    @Test
    fun aReceiveTimeFromTheWireIsOverwrittenByThisDevice() {
        bridge.onMessage(sender, page(mapOf(PushKeys.RECEIVED_AT to "1")))
        assertEquals(now, (sink.pages.single() as IncidentPush).receivedAtMillis)
    }

    @Test
    fun unknownKeysOfAPageAreIgnored() {
        assertEquals(PushOutcome.SHOWN, bridge.onMessage(sender, page(mapOf("from_the_future" to "1", "kind" to "whatever"))))
        assertEquals(id, (sink.pages.single() as IncidentPush).incidentId)
    }

    @Test
    fun aBrokenIncidentIdLeavesTextWithoutButtons() {
        bridge.onMessage(sender, page(mapOf("incident_id" to "not-a-uuid")))
        val p = sink.pages.single()
        assertTrue(p is NoticePush)
        assertEquals("КРИТИЧНО · gateway", p.alertTitle)
    }

    @Test
    fun aMissingOrBrokenNumberLeavesTextWithoutButtons() {
        bridge.onMessage(sender, page() - "number")
        bridge.onMessage(sender, page(mapOf("number" to "0")))
        bridge.onMessage(sender, page(mapOf("number" to "12345678901")))
        assertEquals(3, sink.pages.size)
        assertTrue(sink.pages.all { it is NoticePush })
    }

    @Test
    fun aMalformedActionTokenIsDroppedSoNothingCanBePressedWithIt() {
        for (bad in listOf("dz_ack_a\r\nX-Evil: 1", "other_prefix_abc", "dz_ack_", "dz_ack_" + "a".repeat(600))) {
            sink.pages.clear()
            bridge.onMessage(sender, page(mapOf("action_token" to bad)))
            assertNull(bad, (sink.pages.single() as IncidentPush).actionToken)
        }
    }

    @Test
    fun aRecoveryCarriesNoTokenAndNoCriticalChannel() {
        bridge.onMessage(sender, page(mapOf("event" to "recovery")))
        val p = sink.pages.single() as IncidentPush
        assertNull(p.actionToken)
        assertFalse(p.criticalChannel)
    }

    @Test
    fun aPageWithoutAnIncidentIsANotice() {
        val data = mapOf("severity" to "critical", "event" to "round_invalid", "alert_title" to "Раунд", "alert_body" to "Текст")
        assertEquals(PushOutcome.SHOWN, bridge.onMessage(sender, data))
        assertTrue(sink.pages.single() is NoticePush)
    }

    // ---- messages that are not pages: dropped, nothing shown ----

    @Test
    fun aMessageWithoutDataIsIgnored() {
        assertEquals(PushOutcome.NO_DATA, bridge.onMessage(sender, emptyMap()))
        assertTrue(sink.pages.isEmpty())
        assertEquals(listOf("push no_data"), logs)
    }

    @Test
    fun aTopicMessageIsIgnoredEvenWhenItLooksLikeAPage() {
        assertEquals(PushOutcome.TOPIC, bridge.onMessage("/topics/news", page()))
        assertTrue(sink.pages.isEmpty())
        // A missing sender is not a topic (the library may leave it out): the page is checked as usual.
        assertEquals(PushOutcome.SHOWN, bridge.onMessage(null, page()))
    }

    @Test
    fun dataOfAnotherKindIsIgnored() {
        assertEquals(PushOutcome.NOT_A_PAGE, bridge.onMessage(sender, mapOf("type" to "promo", "url" to "https://example.test")))
        // An incident title alone is not a page: no id, no number, no text of the notifier.
        assertEquals(PushOutcome.NOT_A_PAGE, bridge.onMessage(sender, mapOf("title" to "x", "severity" to "critical")))
        // Texts made only of control characters are empty after cleaning.
        assertEquals(PushOutcome.NOT_A_PAGE, bridge.onMessage(sender, mapOf("alert_title" to "\u0000\u202E", "alert_body" to " ")))
        assertTrue(sink.pages.isEmpty())
    }

    @Test
    fun theKeyCountIsBoundedExactlyAtTheLimit() {
        val base = page()
        val fill = (base.size until FcmBridge.MAX_KEYS).associate { "k$it" to "v" }
        val atLimit = base + fill
        assertEquals(FcmBridge.MAX_KEYS, atLimit.size)
        assertEquals(PushOutcome.SHOWN, bridge.onMessage(sender, atLimit))
        assertEquals(PushOutcome.TOO_LARGE, bridge.onMessage(sender, atLimit + ("one_more" to "v")))
        assertEquals(1, sink.pages.size)
    }

    @Test
    fun theSizeIsBoundedExactlyAtTheLimit() {
        val base = page()
        val used = base.entries.sumOf { it.key.length + it.value.length }
        val padKey = "pad"
        val atLimit = base + (padKey to "x".repeat((FcmBridge.MAX_CHARS - used - padKey.length).toInt()))
        assertEquals(FcmBridge.MAX_CHARS, atLimit.entries.sumOf { (it.key.length + it.value.length).toLong() })
        assertEquals(PushOutcome.SHOWN, bridge.onMessage(sender, atLimit))
        val over = base + (padKey to "x".repeat((FcmBridge.MAX_CHARS - used - padKey.length + 1).toInt()))
        assertEquals(PushOutcome.TOO_LARGE, bridge.onMessage(sender, over))
        assertEquals(1, sink.pages.size)
    }

    // ---- no personal data in the log ----

    @Test
    fun theLogCarriesOutcomeCodesOnly() {
        bridge.onMessage(sender, page())
        bridge.onMessage("/topics/$id", page())
        bridge.onMessage(sender, page(mapOf("incident_id" to "broken")))
        bridge.onMessage(sender, mapOf("type" to "promo"))
        bridge.onNewToken(fcmToken)
        bridge.onNewToken("bad token $actionToken")
        assertEquals(
            listOf("push shown", "push topic", "push shown", "push not_a_page", "push token handed_over", "push token malformed"),
            logs,
        )
        val secrets = listOf(id, env, actionToken, fcmToken, sender, "gateway", "КРИТИЧНО", "33333333", "promo")
        for (line in logs) for (s in secrets) assertFalse("$s in \"$line\"", line.contains(s))
    }

    // ---- token ----

    @Test
    fun aValidTokenIsHandedOverTrimmed() {
        assertEquals(TokenOutcome.HANDED_OVER, bridge.onNewToken("  $fcmToken\n"))
        assertEquals(listOf(fcmToken), sink.tokens)
    }

    @Test
    fun aTokenTheServerWouldRefuseIsNeverHandedOver() {
        val bad = listOf(null, "", "   ", "a".repeat(19), "a".repeat(4097), "abc def ghi jkl mno pqr", "abcdefghijklmnopqrstu\r\nx", "абвгдеёжзийклмнопрсту")
        for (t in bad) assertEquals(t.toString(), TokenOutcome.MALFORMED, bridge.onNewToken(t))
        assertTrue(sink.tokens.isEmpty())
        // Exactly at the bounds of the server's rule.
        assertEquals(TokenOutcome.HANDED_OVER, bridge.onNewToken("a".repeat(20)))
        assertEquals(TokenOutcome.HANDED_OVER, bridge.onNewToken("a".repeat(4096)))
    }

    // ---- the real alerts graph: a new token goes the registration path (POST /me/devices) ----

    internal class MemoryPrefs : SharedPreferences {
        val map = HashMap<String, Any?>()
        override fun getAll(): MutableMap<String, *> = HashMap(map)
        override fun getString(key: String, defValue: String?) = map[key] as String? ?: defValue
        override fun getStringSet(key: String, defValues: MutableSet<String>?): MutableSet<String>? = defValues
        override fun getInt(key: String, defValue: Int) = map[key] as Int? ?: defValue
        override fun getLong(key: String, defValue: Long) = map[key] as Long? ?: defValue
        override fun getFloat(key: String, defValue: Float) = map[key] as Float? ?: defValue
        override fun getBoolean(key: String, defValue: Boolean) = map[key] as Boolean? ?: defValue
        override fun contains(key: String) = map.containsKey(key)
        override fun registerOnSharedPreferenceChangeListener(l: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
        override fun unregisterOnSharedPreferenceChangeListener(l: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            override fun putString(key: String, value: String?) = apply { map[key] = value }
            override fun putStringSet(key: String, values: MutableSet<String>?) = apply { map[key] = values }
            override fun putInt(key: String, value: Int) = apply { map[key] = value }
            override fun putLong(key: String, value: Long) = apply { map[key] = value }
            override fun putFloat(key: String, value: Float) = apply { map[key] = value }
            override fun putBoolean(key: String, value: Boolean) = apply { map[key] = value }
            override fun remove(key: String) = apply { map.remove(key) }
            override fun clear() = apply { map.clear() }
            override fun commit() = true
            override fun apply() = Unit
        }
    }

    /** [sessionLoading]: the session is still being read, so pages are judged by the account of the last session start (as on a cold start). */
    internal class Graph(signedIn: String?, tokenSource: PushTokenSource = PushTokenSource.NONE, sessionLoading: Boolean = false, acceptPush: Boolean = true) {
        val registered = mutableListOf<RegisterDeviceBody>()
        val prefs = AlertPrefs(MemoryPrefs())
        var user: String? = signedIn
        var shadeCleared = 0
        val graph: AlertsGraph

        init {
            // A signed-in session always went through its session start, which records its account.
            if (signedIn != null) prefs.sessionUser = signedIn
            val spent = HashedSpentTokens()
            val noSession = object : SessionActions {
                override suspend fun owner(): SessionOwner? = null
                override suspend fun lookup(incidentId: String, org: String?) = IncidentSnapshot(0, true)
                override suspend fun perform(action: AlertAction, incidentId: String, expectLevel: Int?, snoozeMinutes: Int, org: String?) =
                    ActionOutcome.Sent
            }
            // The stub framework of JVM tests: the context is never used on these paths (no page is drawn).
            val context = ContextWrapper(null)
            graph = AlertsGraph(
                app = context,
                handler = AlertActionHandler({ _, _, _ -> }, noSession, spent, deviceOwner = { null }),
                notifier = AlertNotifier(context),
                spent = spent,
                registrar = { registered += it },
                store = prefs,
                userId = { user },
                origin = { "https://app.dozor.run" },
                clock = { 5_000L },
                scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined),
                criticalAllowed = { true },
                tokenSource = tokenSource,
                acceptPush = acceptPush,
                pageUser = if (sessionLoading) ({ prefs.sessionUser }) else ({ user }),
                cancelNotifications = { shadeCleared++ },
            )
        }
    }

    @Test
    fun aCustomInstallationCannotRegisterOrActOnAnUnscopedCloudPush() = runBlocking {
        val push = requireNotNull(PushParser.parseIncoming(page(), now))
        val g = Graph(signedIn = push.recipient, acceptPush = false)
        g.graph.onNewPushToken(fcmToken)
        assertNull(g.prefs.pushToken)
        g.graph.syncRegistration()
        assertTrue(g.registered.isEmpty())
        assertFalse(g.graph.isForThisAccount(push))
        g.graph.onPage(push)
    }

    @Test
    fun aRefreshedTokenIsRegisteredForTheSignedInAccount() {
        val g = Graph(signedIn = "u-1")
        val b = FcmBridge(g.graph, clock = g.graph.clock, log = {})
        assertEquals(TokenOutcome.HANDED_OVER, b.onNewToken(fcmToken))
        assertEquals(fcmToken, g.prefs.pushToken)
        val body = g.registered.single()
        assertEquals("android", body.platform)
        assertEquals(fcmToken, body.pushToken)
        assertTrue(body.criticalAllowed)
        assertEquals(DeviceOwner("u-1", "https://app.dozor.run", 5_000L), g.graph.deviceOwner())

        // The same token again changes nothing; a rotated one is registered again.
        b.onNewToken(fcmToken)
        assertEquals(1, g.registered.size)
        val rotated = fcmToken.reversed()
        b.onNewToken(rotated)
        assertEquals(listOf(fcmToken, rotated), g.registered.map { it.pushToken })
    }

    @Test
    fun aTokenBeforeSignInIsKeptAndRegisteredAtTheSessionStart() = runBlocking {
        val g = Graph(signedIn = null)
        FcmBridge(g.graph, clock = g.graph.clock, log = {}).onNewToken(fcmToken)
        assertEquals(fcmToken, g.prefs.pushToken)
        assertTrue(g.registered.isEmpty())

        g.user = "u-2"
        g.graph.sessionObserver.started(region = "ru", userId = "u-2")
        assertEquals(fcmToken, g.registered.single().pushToken)
    }

    @Test
    fun aMalformedTokenNeverReplacesTheStoredOne() {
        val g = Graph(signedIn = "u-1")
        val b = FcmBridge(g.graph, clock = g.graph.clock, log = {})
        b.onNewToken(fcmToken)
        assertEquals(TokenOutcome.MALFORMED, b.onNewToken("short"))
        assertEquals(fcmToken, g.prefs.pushToken)
        assertEquals(1, g.registered.size)
    }
}
