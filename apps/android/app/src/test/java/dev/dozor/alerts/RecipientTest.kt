package dev.dozor.alerts

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test

/** T-317: a page acts, opens and shows itself only for the account it was sent to; registration in order; the T-373 review items. */
class RecipientTest {
    private val id = "11111111-1111-4111-8111-111111111111"
    private val env = "22222222-2222-4222-8222-222222222222"
    private val userA = "aaaaaaaa-0000-4000-8000-000000000001"
    private val userB = "bbbbbbbb-0000-4000-8000-000000000002"
    private val origin = "https://app.dozor.run"
    private val fcmToken = "fA1b2C3d4E5:APA91bHUN-x_y.zEXAMPLETOKEN0123456789"

    private fun page(recipient: String? = userA, extra: Map<String, String> = emptyMap()): Map<String, String> = buildMap {
        put("incident_id", id)
        put("number", "147")
        put("severity", "critical")
        put("title", "gateway")
        put("env_id", env)
        put("action_token", "dz_ack_abcDEF123_-x")
        put("event", "critical")
        put("alert_title", "КРИТИЧНО · gateway")
        put("alert_body", "503")
        put("channel", "critical")
        if (recipient != null) put("recipient", recipient)
        putAll(extra)
    }

    @Before
    @After
    fun resetLinks() {
        IncidentLinks.clear()
        IncidentLinks.sessionUser(null)
    }

    // ---- the recipient on the wire ----

    @Test
    fun theRecipientIsReadLowerCasedAndKeptThroughOurOwnExtras() {
        val p = PushParser.parseIncoming(page(recipient = userA.uppercase()), 5_000) as IncidentPush
        assertEquals(userA, p.recipient)
        assertEquals(userA, ActionTarget.of(p).recipient)
        val again = PushParser.parse(PushParser.toData(p)) as IncidentPush
        assertEquals(p, again)
        assertEquals(userA, again.recipient)
    }

    @Test
    fun aMissingOrMalformedRecipientIsNoRecipient() {
        assertNull((PushParser.parse(page(recipient = null)) as IncidentPush).recipient)
        for (bad in listOf("", "u-a", "$userA ", "$userA\n", "x".repeat(5000))) {
            assertNull(bad, (PushParser.parse(page(recipient = bad)) as IncidentPush).recipient)
        }
    }

    @Test
    fun aNoticeCarriesItsRecipientAndPrintsNothingOfIt() {
        val n = PushParser.parse(mapOf("severity" to "warning", "event" to "round_invalid", "alert_title" to "Раунд", "recipient" to userA))
        assertTrue(n is NoticePush)
        assertEquals(userA, n!!.recipient)
        assertFalse(n.toString().contains(userA))
        assertFalse(n.toString().contains("Раунд"))
    }

    // ---- arrival: only the signed-in account's page is drawn ----

    @Test
    fun aPageOfThePreviousAccountArrivingAfterTheNewSignInIsOnlyTheSignInNotice() {
        val spent = HashedSpentTokens()
        val ofA = PushParser.parseIncoming(page(recipient = userA), 5_000)!!
        assertEquals(PageIntake.SIGN_IN_NOTICE, PageIntake.of(ofA, signedInUser = userB, spent))
        assertEquals(PageIntake.SHOW, PageIntake.of(ofA, signedInUser = userA, spent))
        assertEquals(PageIntake.SHOW, PageIntake.of(ofA, signedInUser = userA.uppercase(), spent))
    }

    @Test
    fun aPageWithoutARecipientOrWithNobodySignedInIsOnlyTheSignInNotice() {
        val spent = HashedSpentTokens()
        val noRecipient = PushParser.parse(page(recipient = null))!!
        assertEquals(PageIntake.SIGN_IN_NOTICE, PageIntake.of(noRecipient, userA, spent))
        assertEquals(PageIntake.SIGN_IN_NOTICE, PageIntake.of(PushParser.parse(page())!!, signedInUser = null, spent))
        assertEquals(PageIntake.SIGN_IN_NOTICE, PageIntake.of(PushParser.parse(page())!!, signedInUser = "", spent))
        // notices too: their texts are another account's as well
        val notice = PushParser.parse(mapOf("event" to "round_invalid", "alert_title" to "x", "recipient" to userA))!!
        assertEquals(PageIntake.SIGN_IN_NOTICE, PageIntake.of(notice, userB, spent))
        assertEquals(PageIntake.SHOW, PageIntake.of(notice, userA, spent))
        val anonymousNotice = PushParser.parse(mapOf("event" to "round_invalid", "alert_title" to "x"))!!
        assertEquals(PageIntake.SIGN_IN_NOTICE, PageIntake.of(anonymousNotice, userA, spent))
    }

    @Test
    fun aPageWhoseTokenWasPressedIsOldNewsButAForeignOneIsNeverAnsweredOldNews() {
        val spent = HashedSpentTokens().apply { add("dz_ack_abcDEF123_-x") }
        val p = PushParser.parse(page())!!
        assertEquals(PageIntake.ALREADY_ANSWERED, PageIntake.of(p, userA, spent))
        assertEquals(PageIntake.SIGN_IN_NOTICE, PageIntake.of(p, userB, spent))
    }

    @Test
    fun theSignInNoticeHasItsOwnNotificationId() {
        assertEquals(0, AlertRouting.SIGN_IN_NOTICE_ID)
        for (event in listOf("round_invalid", "escalation_invalid", "", "x")) {
            val n = AlertRouting.noticeId(event)
            assertTrue(n != AlertRouting.SIGN_IN_NOTICE_ID && n % 2 == 0 && n > 0)
        }
        assertTrue(AlertRouting.incidentId(id) % 2 == 1)
    }

    @Test
    fun theGraphShowsD1OnlyForThePagesRecipient() {
        val g = FcmBridgeTest.Graph(signedIn = userB)
        assertFalse(g.graph.isForThisAccount(PushParser.parse(page(recipient = userA))!!))
        assertFalse(g.graph.isForThisAccount(PushParser.parse(page(recipient = null))!!))
        assertTrue(g.graph.isForThisAccount(PushParser.parse(page(recipient = userB))!!))
        g.user = null
        assertFalse(g.graph.isForThisAccount(PushParser.parse(page(recipient = userB))!!))
    }

    @Test
    fun aStaleAccountOfTheLastSessionStartIsEndedWhenTheSessionTurnsOutSignedOut() = runBlocking {
        // A was signed in; the stored session vanished (Keystore key lost), and a restore found nothing: SessionManager announces no
        // end, so the record of A stays and a cold start would draw A's pages, with buttons, while the session is read.
        val g = FcmBridgeTest.Graph(signedIn = userA, sessionLoading = true)
        val ofA = PushParser.parse(page(recipient = userA))!!
        assertTrue(g.graph.isForThisAccount(ofA)) // the hazard
        IncidentLinks.sessionUser(userA)
        g.graph.onSignedOut()
        assertNull(g.prefs.sessionUser)
        assertEquals(1, g.shadeCleared) // a page of A drawn meanwhile goes too
        assertFalse(g.graph.isForThisAccount(ofA))
        assertEquals(PageIntake.SIGN_IN_NOTICE, PageIntake.of(ofA, g.prefs.sessionUser, HashedSpentTokens()))
        IncidentLinks.offer(link, userA)
        assertNull(IncidentLinks.pending.value) // links of A no longer open either
        // nothing recorded: nothing to end, nothing touched
        g.graph.onSignedOut()
        assertNull(g.prefs.sessionUser)
        assertEquals(1, g.shadeCleared)
    }

    // ---- a tap opens the incident only in the recipient's session ----

    private val link = IncidentLink(id, 147)

    @Test
    fun aLinkTappedBeforeTheSessionIsKnownOpensOnlyForItsRecipient() {
        IncidentLinks.offer(link, userA)
        assertNull(IncidentLinks.pending.value) // nobody known yet: waits
        IncidentLinks.sessionUser(userA)
        assertEquals(link, IncidentLinks.pending.value)
        IncidentLinks.consume(link)
        assertNull(IncidentLinks.pending.value)
    }

    @Test
    fun aLinkOfThePreviousAccountNeverOpensInTheNewSession() {
        IncidentLinks.offer(link, userA)
        IncidentLinks.sessionUser(userB)
        assertNull(IncidentLinks.pending.value)
        // dropped, not kept for later
        IncidentLinks.sessionUser(userA)
        assertNull(IncidentLinks.pending.value)

        // offered while B is already signed in
        IncidentLinks.sessionUser(userB)
        IncidentLinks.offer(link, userA)
        assertNull(IncidentLinks.pending.value)
    }

    @Test
    fun aLinkWithoutARecipientNeverOpens() {
        IncidentLinks.sessionUser(userA)
        for (bad in listOf(null, "", "u-a")) {
            IncidentLinks.offer(link, bad)
            assertNull(bad, IncidentLinks.pending.value)
        }
    }

    @Test
    fun aLinkOfTheSignedInAccountOpensAtOnceAndASignOutHidesIt() {
        IncidentLinks.sessionUser(userA)
        IncidentLinks.offer(link, userA.uppercase())
        assertEquals(link, IncidentLinks.pending.value)
        IncidentLinks.sessionUser(null)
        assertNull(IncidentLinks.pending.value)
    }

    // ---- registration: one at a time, never recorded for an account that is no longer the session's ----

    private class MemStore(
        override var pushToken: String? = null,
        override var sessionUser: String? = null,
        override var lastSent: RegistrationPolicy.Sent? = null,
    ) : RegistrationStore

    private class GatedRegistrar(private val store: MemStore) : DeviceRegistrar {
        val bodies = mutableListOf<RegisterDeviceBody>()
        val asUser = mutableListOf<String?>()
        val gate = CompletableDeferred<Unit>()
        var fail: ApiException? = null

        override suspend fun register(body: RegisterDeviceBody) {
            bodies += body
            asUser += store.sessionUser
            if (bodies.size == 1) gate.await()
            fail?.let { throw it }
        }
    }

    private fun sync(store: MemStore, registrar: DeviceRegistrar, at: () -> String? = { origin }) =
        RegistrationSync(registrar, store, at, criticalAllowed = { true }, clock = { 5_000L })

    @Test
    fun aLateAnswerForThePreviousAccountNeverMakesItTheDeviceOwner() = runBlocking {
        val store = MemStore(pushToken = fcmToken, sessionUser = userA)
        val registrar = GatedRegistrar(store)
        val s = sync(store, registrar)
        // A's session start: its request hangs
        val a = async(start = CoroutineStart.UNDISPATCHED) { s.sync(userA) }
        // A signs out, B signs in: B's session start asks too, and waits for A's call
        store.sessionUser = userB
        val b = async(start = CoroutineStart.UNDISPATCHED) { s.sync(userB) }
        assertEquals(1, registrar.bodies.size) // one at a time
        registrar.gate.complete(Unit)
        assertFalse(a.await()) // the session moved during A's request: nothing recorded for A
        assertTrue(b.await())
        assertEquals(DeviceOwner(userB, origin, 5_000L), store.lastSent?.owner)
        assertEquals(listOf(userA, userB), registrar.asUser)
    }

    @Test
    fun twoTokensInARowAreRecordedInTheirOrder() = runBlocking {
        // onNewToken and onRegistered both fire, then FCM rotates the token
        val store = MemStore(pushToken = fcmToken, sessionUser = userA)
        val registrar = GatedRegistrar(store)
        val s = sync(store, registrar)
        val first = async(start = CoroutineStart.UNDISPATCHED) { s.sync(userA) }
        val rotated = fcmToken.reversed()
        store.pushToken = rotated
        val second = async(start = CoroutineStart.UNDISPATCHED) { s.sync(userA) }
        registrar.gate.complete(Unit)
        assertTrue(first.await())
        assertTrue(second.await())
        assertEquals(listOf(fcmToken, rotated), registrar.bodies.map { it.pushToken })
        assertEquals(HashedSpentTokens.hash(rotated), store.lastSent?.tokenHash)
    }

    @Test
    fun aCallForAnAccountThatIsNotTheSessionsRegistersNothing() = runBlocking {
        val store = MemStore(pushToken = fcmToken, sessionUser = userB)
        val registrar = GatedRegistrar(store).apply { gate.complete(Unit) }
        assertFalse(sync(store, registrar).sync(userA))
        assertFalse(sync(store, registrar).sync(null))
        store.sessionUser = null
        assertFalse(sync(store, registrar).sync(userB))
        assertTrue(registrar.bodies.isEmpty())
        assertNull(store.lastSent)
    }

    @Test
    fun anOriginChangeDuringTheRequestRecordsNothing() = runBlocking {
        val store = MemStore(pushToken = fcmToken, sessionUser = userA)
        val registrar = GatedRegistrar(store)
        var at = origin
        val s = sync(store, registrar, at = { at })
        val call = async(start = CoroutineStart.UNDISPATCHED) { s.sync(userA) }
        at = "https://other.example.test"
        registrar.gate.complete(Unit)
        assertFalse(call.await())
        assertNull(store.lastSent)
    }

    @Test
    fun aRefusedRegistrationIsRetriedAtTheNextChance() = runBlocking {
        val store = MemStore(pushToken = fcmToken, sessionUser = userA)
        val registrar = GatedRegistrar(store).apply {
            gate.complete(Unit)
            fail = ApiException(ApiErrorCode.NETWORK)
        }
        val s = sync(store, registrar)
        assertFalse(s.sync(userA))
        assertNull(store.lastSent)
        registrar.fail = null
        assertTrue(s.sync(userA))
        assertEquals(userA, store.lastSent?.userId)
        assertFalse(s.sync(userA)) // nothing changed
        assertEquals(2, registrar.bodies.size)
    }

    // ---- the session's restore: a Keystore error does not count as done ----

    @Test
    fun aRestoreThatThrowsIsTriedAgainByTheNextPress() = runBlocking {
        val once = OnceUntilDone()
        var runs = 0
        try {
            once.runOnce {
                runs++
                throw IllegalStateException("keystore")
            }
            fail("no error")
        } catch (e: IllegalStateException) {
            // the press answers "sign in"
        }
        assertTrue(once.runOnce { runs++ })
        assertFalse(once.runOnce { runs++ }) // done once: never again in this process
        assertEquals(2, runs)
    }

    @Test
    fun aCancelledRestoreIsTriedAgain() = runBlocking {
        val once = OnceUntilDone()
        val job = launch(start = CoroutineStart.UNDISPATCHED) { once.runOnce { awaitCancellation() } }
        assertFalse(once.runOnce { fail("runs while the first is in progress") })
        job.cancel()
        job.join()
        assertTrue(once.runOnce { })
    }

    // ---- the FCM token at a session start ----

    private class FakeTokenSource : PushTokenSource {
        val asked = mutableListOf<(String?) -> Unit>()
        override fun fetch(onToken: (String?) -> Unit) {
            asked += onToken
        }
    }

    @Test
    fun aSessionStartAsksForTheTokenOnceAndRegistersIt() = runBlocking {
        val source = FakeTokenSource()
        val g = FcmBridgeTest.Graph(signedIn = null, tokenSource = source)
        g.user = "u-2"
        g.graph.sessionObserver.started(region = "ru", userId = "u-2")
        g.graph.sessionObserver.started(region = "ru", userId = "u-2") // the same start again: not asked again
        assertEquals(1, source.asked.size)
        source.asked.single()(fcmToken)
        assertEquals(fcmToken, g.registered.single().pushToken)
        assertEquals("u-2", g.graph.deviceOwner()?.userId)
    }

    @Test
    fun aFetchedTokenIsCheckedLikeTheServicesOne() = runBlocking {
        val source = FakeTokenSource()
        val g = FcmBridgeTest.Graph(signedIn = null, tokenSource = source)
        g.user = "u-2"
        g.graph.sessionObserver.started(region = "ru", userId = "u-2")
        source.asked.single()(null)
        source.asked.single()("short")
        source.asked.single()("bad token with spaces 0123456789")
        assertNull(g.prefs.pushToken)
        assertTrue(g.registered.isEmpty())
    }

    @Test
    fun withoutFirebaseNothingIsFetchedAndNothingCrashes() {
        val logs = mutableListOf<String>()
        var got = 0
        FirebasePushTokenSource(log = { logs += it }, messaging = { throw IllegalStateException("Default FirebaseApp is not initialized") })
            .fetch { got++ }
        assertEquals(0, got)
        assertEquals(listOf("push token no_firebase"), logs)
    }

    @Test
    fun withoutFirebaseTheRealLibraryIsAlsoSafe() {
        // The JVM tests have no google-services.json and no FirebaseApp, as a build without the config file.
        val logs = mutableListOf<String>()
        var got = 0
        FirebasePushTokenSource(log = { logs += it }).fetch { got++ }
        assertEquals(0, got)
        assertEquals(listOf("push token no_firebase"), logs)
    }

    // ---- FCM dropped messages ----

    @Test
    fun deletedMessagesAreAFixedLogLineAndShowNothing() {
        val logs = mutableListOf<String>()
        val pages = mutableListOf<AlertPush>()
        val sink = object : PushSink {
            override fun onPage(push: AlertPush) {
                pages += push
            }

            override fun onNewPushToken(token: String) = Unit
        }
        FcmBridge(sink, clock = { 1L }, log = { logs += it }).onDeleted()
        assertEquals(listOf("push deleted_on_server"), logs)
        assertTrue(pages.isEmpty())
    }
}
