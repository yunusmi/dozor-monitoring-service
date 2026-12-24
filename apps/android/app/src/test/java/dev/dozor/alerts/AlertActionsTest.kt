package dev.dozor.alerts

import dev.dozor.core.FakeTransport
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.Region
import dev.dozor.core.reply
import dev.dozor.incidents.AckBody
import dev.dozor.incidents.ActionOutcome
import dev.dozor.incidents.EscalateBody
import dev.dozor.incidents.IncidentAction
import dev.dozor.incidents.SnoozeBody
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** The button to the request, the token's own client, and the fallback from the token to the signed-in session. */
class AlertActionsTest {
    private val id = "11111111-1111-4111-8111-111111111111"

    // ---- request mapping ----

    @Test
    fun eachButtonIsItsContractRequest() {
        val ack = AlertRequests.of(AlertAction.ACK, id, expectLevel = 4)
        assertEquals("/api/v1/incidents/$id/ack", ack.path)
        assertEquals(ActionBody.Ack(AckBody("android")), ack.body)

        val esc = AlertRequests.of(AlertAction.ESCALATE, id, expectLevel = 2)
        assertEquals("/api/v1/incidents/$id/escalate", esc.path)
        assertEquals(ActionBody.Escalate(EscalateBody(2)), esc.body)
        assertEquals(ActionBody.Escalate(null), AlertRequests.of(AlertAction.ESCALATE, id, expectLevel = null).body)

        val snooze = AlertRequests.of(AlertAction.SNOOZE, id, expectLevel = null)
        assertEquals("/api/v1/incidents/$id/snooze", snooze.path)
        assertEquals(ActionBody.Snooze(SnoozeBody(10)), snooze.body)

        assertEquals(IncidentAction.ACK, AlertRequests.kindOf(AlertAction.ACK))
        assertEquals(IncidentAction.ESCALATE, AlertRequests.kindOf(AlertAction.ESCALATE))
        assertEquals(IncidentAction.SNOOZE, AlertRequests.kindOf(AlertAction.SNOOZE))
    }

    @Test
    fun aBadIdOrSnoozeLengthNeverReachesTheWire() {
        for (call in listOf<() -> Unit>(
            { AlertRequests.of(AlertAction.ACK, "../me", null) },
            { AlertRequests.of(AlertAction.SNOOZE, id, null, snoozeMinutes = 0) },
            { AlertRequests.of(AlertAction.SNOOZE, id, null, snoozeMinutes = 1441) },
        )) {
            try {
                call()
                fail("accepted")
            } catch (e: IllegalArgumentException) {
                // refused
            }
        }
    }

    // ---- the token's client ----

    private var sessionAsked = 0

    private fun tokenSender(t: FakeTransport) = HttpTokenActionSender { token ->
        ApiClient(config = { ApiConfig.forRegion(Region.RU) }, transport = t, accessToken = { token }, onUnauthorized = { sessionAsked++; false })
    }

    @Test
    fun theTokenIsTheBearerAndTheBodyIsTheContracts() = runBlocking {
        val t = FakeTransport { reply(200, "{}") }
        tokenSender(t).send(AlertRequests.of(AlertAction.ESCALATE, id, 3), "dz_ack_tok", "key-1")
        val r = t.requests.single()
        assertEquals("POST", r.method)
        assertEquals("https://app.dozor.run/api/v1/incidents/$id/escalate", r.url)
        assertEquals("Bearer dz_ack_tok", r.headers["Authorization"])
        assertEquals("key-1", r.headers["Idempotency-Key"])
        assertEquals("""{"expect_level":3}""", r.body)
    }

    @Test
    fun anEscalationWithoutALevelHasNoBodyAndAckSaysAndroid() = runBlocking {
        val t = FakeTransport { reply(204) }
        tokenSender(t).send(AlertRequests.of(AlertAction.ESCALATE, id, null), "dz_ack_tok", "k")
        tokenSender(t).send(AlertRequests.of(AlertAction.ACK, id, null), "dz_ack_tok", "k")
        tokenSender(t).send(AlertRequests.of(AlertAction.SNOOZE, id, null), "dz_ack_tok", "k")
        assertNull(t.requests[0].body)
        assertEquals("""{"source":"android"}""", t.requests[1].body)
        assertEquals("""{"minutes":10}""", t.requests[2].body)
    }

    @Test
    fun aSpentTokenIsOneRequestAndATypedError() = runBlocking {
        val t = FakeTransport { reply(401, """{"error":{"code":"token_invalid","message":"open the app"}}""") }
        try {
            tokenSender(t).send(AlertRequests.of(AlertAction.ACK, id, null), "dz_ack_tok", "k")
            fail("no error")
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.TOKEN_INVALID, e.code)
        }
        assertEquals(1, t.requests.size)
        assertEquals(1, sessionAsked) // the client's own hook, which says "no": the session is never involved
    }

    @Test
    fun tokenErrorsAreClassified() {
        assertEquals(TokenNext.UseSession, TokenNext.of(ApiException(ApiErrorCode.TOKEN_INVALID, 401)))
        assertEquals(TokenNext.UseSession, TokenNext.of(ApiException(ApiErrorCode.TOKEN_EXPIRED, 401)))
        assertEquals(TokenNext.UseSession, TokenNext.of(ApiException(ApiErrorCode.UNAUTHENTICATED, 401)))
        assertEquals(TokenNext.Transient, TokenNext.of(ApiException(ApiErrorCode.NETWORK)))
        assertEquals(TokenNext.Transient, TokenNext.of(ApiException(ApiErrorCode.TIMEOUT)))
        assertEquals(TokenNext.Transient, TokenNext.of(ApiException(ApiErrorCode.UNAVAILABLE, 503)))
        assertEquals(TokenNext.Done, TokenNext.of(ApiException(ApiErrorCode.MALFORMED_RESPONSE, 200)))
        assertEquals(TokenNext.Refused(ApiErrorCode.INVALID_STATE), TokenNext.of(ApiException(ApiErrorCode.INVALID_STATE, 409)))
        assertEquals(TokenNext.Refused(ApiErrorCode.FORBIDDEN), TokenNext.of(ApiException(ApiErrorCode.FORBIDDEN, 403)))
    }

    // ---- the handler: token first, then the session (only the device owner's, for pages after its registration) ----

    private val origin = "https://app.dozor.run"
    private val userA = SessionOwner("u-a", origin)
    private val deviceA = DeviceOwner("u-a", origin, sinceMillis = 1_000)

    private class FakeTokens(var fail: ApiException? = null, var hang: Boolean = false) : TokenActionSender {
        val sent = ArrayList<Pair<ActionRequest, String>>()
        override suspend fun send(request: ActionRequest, token: String, idempotencyKey: String) {
            sent += request to token
            if (hang) awaitCancellation()
            fail?.let { throw it }
        }
    }

    private inner class FakeSession(
        var owner: SessionOwner? = userA,
        var snapshot: IncidentSnapshot? = IncidentSnapshot(escalationLevel = 1, open = true),
        var outcome: ActionOutcome = ActionOutcome.Sent,
        var hangLookup: Boolean = false,
    ) : SessionActions {
        val performed = ArrayList<List<Any?>>()
        var lookups = 0

        /** The company each lookup and each perform was asked for (T-415). */
        val lookupOrgs = ArrayList<String?>()
        val performedOrgs = ArrayList<String?>()

        /** Answers of the first owner() calls, before [owner] (an account switch during a press). */
        val firstOwners = ArrayList<SessionOwner?>()
        override suspend fun owner() = if (firstOwners.isNotEmpty()) firstOwners.removeAt(0) else owner
        override suspend fun lookup(incidentId: String, org: String?): IncidentSnapshot {
            lookups++
            lookupOrgs += org
            if (hangLookup) awaitCancellation()
            return snapshot ?: throw ApiException(ApiErrorCode.NETWORK)
        }
        override suspend fun perform(action: AlertAction, incidentId: String, expectLevel: Int?, snoozeMinutes: Int, org: String?): ActionOutcome {
            performed += listOf(action, incidentId, expectLevel, snoozeMinutes)
            performedOrgs += org
            return outcome
        }
    }

    private fun target(
        token: String? = "dz_ack_tok",
        level: Int? = null,
        receivedAt: Long? = 2_000,
        recipient: String? = "u-a",
        org: String? = null,
    ) = ActionTarget(id, 147, token, level, receivedAt, recipient, org)

    private fun handler(
        tokens: FakeTokens,
        session: FakeSession,
        spent: SpentTokens = HashedSpentTokens(),
        device: DeviceOwner? = deviceA,
    ) = AlertActionHandler(
        tokens, session, spent, deviceOwner = { device }, newKey = { "key" }, tokenTimeoutMillis = 200, lookupTimeoutMillis = 200,
    )

    @Test
    fun theTokenWorksAloneAndIsSpent() = runBlocking {
        val tokens = FakeTokens()
        val session = FakeSession()
        val spent = HashedSpentTokens()
        assertEquals(AlertResult.Done(viaToken = true), handler(tokens, session, spent).handle(target(), AlertAction.ACK))
        assertTrue(session.performed.isEmpty())
        assertTrue(spent.contains("dz_ack_tok"))
    }

    @Test
    fun aRefusedTokenFallsBackToTheOwnersSession() = runBlocking {
        for (code in listOf(ApiErrorCode.TOKEN_INVALID, ApiErrorCode.TOKEN_EXPIRED)) {
            val session = FakeSession()
            val r = handler(FakeTokens(ApiException(code, 401)), session).handle(target(), AlertAction.ACK)
            assertEquals(AlertResult.Done(viaToken = false), r)
            assertEquals(listOf<Any?>(AlertAction.ACK, id, null, 10), session.performed.single())
        }
    }

    @Test
    fun withNobodySignedInNothingIsSentNotEvenTheToken() = runBlocking {
        // T-317: a page is nobody's while nobody is signed in; its one-time token stays unspent
        val tokens = FakeTokens()
        val spent = HashedSpentTokens()
        for (action in AlertAction.entries) {
            val r = handler(tokens, FakeSession(owner = null), spent).handle(target(level = 1), action)
            assertEquals("$action", AlertResult.SignInNeeded, r)
        }
        assertTrue(tokens.sent.isEmpty())
        assertFalse(spent.contains("dz_ack_tok"))
    }

    @Test
    fun noAnswerGoesToTheSessionsQueue() = runBlocking {
        val session = FakeSession(outcome = ActionOutcome.Queued)
        val r = handler(FakeTokens(ApiException(ApiErrorCode.NETWORK)), session).handle(target(), AlertAction.ACK)
        assertEquals(AlertResult.Queued, r)
        assertEquals(1, session.performed.size)
    }

    @Test
    fun noAnswerWhenTheSessionMayNotQueueThisPageIsOffline() = runBlocking {
        // the page is this account's, but the device is not registered to it yet: the token got no answer, nothing to queue with
        val session = FakeSession()
        val r = handler(FakeTokens(ApiException(ApiErrorCode.TIMEOUT)), session, device = null).handle(target(), AlertAction.ACK)
        assertEquals(AlertResult.Offline, r)
        assertTrue(session.performed.isEmpty())
    }

    @Test
    fun aRefusalOfTheActionIsFinal() = runBlocking {
        val session = FakeSession()
        val r = handler(FakeTokens(ApiException(ApiErrorCode.INVALID_STATE, 409)), session).handle(target(), AlertAction.ACK)
        assertEquals(AlertResult.Refused(ApiErrorCode.INVALID_STATE), r)
        assertTrue(session.performed.isEmpty())
    }

    @Test
    fun aSpentTokenIsNotSentAgain() = runBlocking {
        val tokens = FakeTokens()
        val session = FakeSession()
        val spent = HashedSpentTokens().apply { add("dz_ack_tok") }
        assertEquals(AlertResult.Done(viaToken = false), handler(tokens, session, spent).handle(target(), AlertAction.SNOOZE))
        assertTrue(tokens.sent.isEmpty())
        assertEquals(1, session.performed.size)
    }

    @Test
    fun twoPressesOfOnePageSendItsTokenOnce() = runBlocking {
        val tokens = FakeTokens()
        val spent = HashedSpentTokens()
        val h = handler(tokens, FakeSession(), spent)
        h.handle(target(), AlertAction.ACK)
        h.handle(target(), AlertAction.ACK)
        assertEquals(1, tokens.sent.size)
    }

    @Test
    fun noTokenAndNoSession() = runBlocking {
        assertEquals(AlertResult.SignInNeeded, handler(FakeTokens(), FakeSession(owner = null)).handle(target(token = null), AlertAction.ACK))
    }

    @Test
    fun anUnreadable2xxCountsAsDone() = runBlocking {
        val r = handler(FakeTokens(ApiException(ApiErrorCode.MALFORMED_RESPONSE, 200)), FakeSession()).handle(target(), AlertAction.ACK)
        assertEquals(AlertResult.Done(viaToken = true), r)
    }

    @Test
    fun sessionOutcomesMap() = runBlocking {
        val cases = mapOf(
            ActionOutcome.NotSaved to AlertResult.NotSaved,
            ActionOutcome.SessionEnded to AlertResult.SignInNeeded,
            ActionOutcome.Rejected(ApiErrorCode.FORBIDDEN) to AlertResult.Refused(ApiErrorCode.FORBIDDEN),
        )
        for ((outcome, expected) in cases) {
            assertEquals(expected, handler(FakeTokens(), FakeSession(outcome = outcome)).handle(target(token = null), AlertAction.ACK))
        }
    }

    // ---- a page of user A is never acted on with user B's session ----

    @Test
    fun theGuardAllowsOnlyTheRegisteredOwnerForLaterPages() {
        assertTrue(FallbackGuard.allows(userA, deviceA, receivedAtMillis = 1_000))
        assertTrue(FallbackGuard.allows(userA, deviceA, receivedAtMillis = 5_000))
        assertFalse(FallbackGuard.allows(SessionOwner("u-b", origin), deviceA, 5_000)) // another account
        assertFalse(FallbackGuard.allows(SessionOwner("u-a", "https://other.example.test"), deviceA, 5_000)) // another origin
        assertFalse(FallbackGuard.allows(userA, deviceA, receivedAtMillis = 999)) // arrived before the registration
        assertFalse(FallbackGuard.allows(userA, deviceA, receivedAtMillis = null)) // unknown arrival
        assertFalse(FallbackGuard.allows(null, deviceA, 5_000)) // nobody signed in
        assertFalse(FallbackGuard.allows(userA, null, 5_000)) // never registered
    }

    @Test
    fun aSpentTokenOfAnotherAccountsPageNeverUsesTheCurrentSession() = runBlocking {
        // A signed out, B signed in on the same phone; A's page arrives and its token is refused
        val userB = SessionOwner("u-b", origin)
        for (fail in listOf(ApiException(ApiErrorCode.TOKEN_EXPIRED, 401), ApiException(ApiErrorCode.NETWORK))) {
            val session = FakeSession(owner = userB, outcome = ActionOutcome.Sent)
            val tokens = FakeTokens(fail)
            for (action in AlertAction.entries) {
                val r = handler(tokens, session).handle(target(level = 1), action)
                assertEquals("$action $fail", AlertResult.SignInNeeded, r)
            }
            assertTrue(tokens.sent.isEmpty()) // T-317: A's token is not even tried in B's session
            assertTrue(session.performed.isEmpty())
            assertEquals(0, session.lookups)
        }
    }

    @Test
    fun aPageFromBeforeTheCurrentOwnersRegistrationIsNotActedOnWithTheSession() = runBlocking {
        // B is signed in and the device is registered to B since 3000; the page (addressed to B) came at 2000
        val session = FakeSession(owner = SessionOwner("u-b", origin))
        val r = handler(FakeTokens(ApiException(ApiErrorCode.TOKEN_INVALID, 401)), session, device = DeviceOwner("u-b", origin, 3_000))
            .handle(target(receivedAt = 2_000, recipient = "u-b"), AlertAction.ACK)
        assertEquals(AlertResult.SignInNeeded, r)
        assertTrue(session.performed.isEmpty())
    }

    // ---- T-317: the recipient of the page must be the signed-in account ----

    @Test
    fun aPageOfThePreviousAccountArrivingAfterTheNewRegistrationSendsNothing() = runBlocking {
        // A signed out, B signed in and registered the device at 3000; A's page (sent before the server moved the token) arrives
        // at 5000, after B's registration, with A's valid one-time token. FallbackGuard alone would not stop it for the session
        // step; the recipient check stops everything, the token included.
        val userB = SessionOwner("u-b", origin)
        val deviceB = DeviceOwner("u-b", origin, sinceMillis = 3_000)
        val tokens = FakeTokens()
        val spent = HashedSpentTokens()
        val session = FakeSession(owner = userB)
        for (action in AlertAction.entries) {
            val r = handler(tokens, session, spent, device = deviceB).handle(target(receivedAt = 5_000, recipient = "u-a"), action)
            assertEquals("$action", AlertResult.SignInNeeded, r)
        }
        assertTrue(tokens.sent.isEmpty())
        assertFalse(spent.contains("dz_ack_tok"))
        assertTrue(session.performed.isEmpty())
        assertEquals(0, session.lookups)
        // the same page addressed to B is B's: it acts
        assertEquals(
            AlertResult.Done(viaToken = true),
            handler(tokens, session, spent, device = deviceB).handle(target(receivedAt = 5_000, recipient = "u-b"), AlertAction.ACK),
        )
    }

    @Test
    fun aPageWithoutARecipientSendsNothing() = runBlocking {
        val tokens = FakeTokens()
        val session = FakeSession()
        for (recipient in listOf(null, "")) {
            for (action in AlertAction.entries) {
                assertEquals(AlertResult.SignInNeeded, handler(tokens, session).handle(target(level = 1, recipient = recipient), action))
            }
        }
        assertTrue(tokens.sent.isEmpty())
        assertTrue(session.performed.isEmpty())
        assertEquals(0, session.lookups)
    }

    @Test
    fun anAccountSwitchDuringAPressNeverActsWithTheNewSession() = runBlocking {
        // the press starts in A's session (the device is A's); A's token is refused; by then B is signed in on the same origin
        val session = FakeSession(owner = SessionOwner("u-b", origin))
        session.firstOwners += userA
        val r = handler(FakeTokens(ApiException(ApiErrorCode.TOKEN_INVALID, 401)), session).handle(target(level = 1), AlertAction.ACK)
        assertEquals(AlertResult.SignInNeeded, r)
        assertTrue(session.performed.isEmpty())
    }

    @Test
    fun theRecipientIsComparedWithoutCase() {
        assertTrue(RecipientGuard.mine("AAAAAAAA-1111-4111-8111-111111111111", "aaaaaaaa-1111-4111-8111-111111111111"))
        assertFalse(RecipientGuard.mine("u-a", "u-b"))
        assertFalse(RecipientGuard.mine(null, "u-a"))
        assertFalse(RecipientGuard.mine("u-a", null))
        assertFalse(RecipientGuard.mine("", ""))
        assertFalse(RecipientGuard.mine(null, null))
    }

    @Test
    fun withoutARegistrationOrAReceiveTimeTheSessionIsNotUsed() = runBlocking {
        val refused = ApiException(ApiErrorCode.TOKEN_INVALID, 401)
        val s1 = FakeSession()
        assertEquals(AlertResult.SignInNeeded, handler(FakeTokens(refused), s1, device = null).handle(target(), AlertAction.ACK))
        val s2 = FakeSession()
        assertEquals(AlertResult.SignInNeeded, handler(FakeTokens(refused), s2).handle(target(receivedAt = null), AlertAction.ACK))
        assertTrue(s1.performed.isEmpty() && s2.performed.isEmpty())
    }

    // ---- bounded steps: a slow network still ends in the queue ----

    @Test
    fun aTokenRequestWithNoAnswerInTimeGoesToTheQueue() = runBlocking {
        val session = FakeSession(outcome = ActionOutcome.Queued)
        val r = handler(FakeTokens(hang = true), session).handle(target(), AlertAction.ACK)
        assertEquals(AlertResult.Queued, r)
        assertEquals(1, session.performed.size)
    }

    @Test
    fun aLevelLookupWithNoAnswerInTimeLeavesTheLevelUnknown() = runBlocking {
        val tokens = FakeTokens()
        val session = FakeSession(hangLookup = true)
        assertEquals(AlertResult.Done(viaToken = true), handler(tokens, session).handle(target(), AlertAction.ESCALATE))
        assertEquals(ActionBody.Escalate(null), tokens.sent.single().first.body)
        // and with the token refused, an unknown level never escalates through the session
        val session2 = FakeSession(hangLookup = true)
        val r = handler(FakeTokens(ApiException(ApiErrorCode.TOKEN_INVALID, 401)), session2).handle(target(token = "dz_ack_other"), AlertAction.ESCALATE)
        assertEquals(AlertResult.OpenApp, r)
        assertTrue(session2.performed.isEmpty())
    }

    // ---- escalation: always with the level the person saw ----

    @Test
    fun theLevelOfThePushIsUsedAsIs() = runBlocking {
        val tokens = FakeTokens()
        val session = FakeSession()
        handler(tokens, session).handle(target(level = 4), AlertAction.ESCALATE)
        assertEquals(0, session.lookups)
        assertEquals(ActionBody.Escalate(EscalateBody(4)), tokens.sent.single().first.body)
    }

    @Test
    fun theLevelIsReadBeforeAnythingIsSentAndTheFallbackKeepsIt() = runBlocking {
        val tokens = FakeTokens(ApiException(ApiErrorCode.NETWORK))
        val session = FakeSession(snapshot = IncidentSnapshot(escalationLevel = 2, open = true), outcome = ActionOutcome.Queued)
        assertEquals(AlertResult.Queued, handler(tokens, session).handle(target(), AlertAction.ESCALATE))
        assertEquals(1, session.lookups)
        assertEquals(ActionBody.Escalate(EscalateBody(2)), tokens.sent.single().first.body)
        assertEquals(listOf<Any?>(AlertAction.ESCALATE, id, 2, 10), session.performed.single())
    }

    @Test
    fun aResolvedIncidentIsNotEscalatedAndTheTokenIsKept() = runBlocking {
        val tokens = FakeTokens()
        val spent = HashedSpentTokens()
        val session = FakeSession(snapshot = IncidentSnapshot(escalationLevel = 2, open = false))
        assertEquals(AlertResult.AlreadyResolved, handler(tokens, session, spent).handle(target(), AlertAction.ESCALATE))
        assertTrue(tokens.sent.isEmpty())
        assertFalse(spent.contains("dz_ack_tok"))
    }

    @Test
    fun anUnknownLevelNeverEscalatesThroughTheSession() = runBlocking {
        // the level could not be read, and the token was refused: the session would escalate unguarded, so it is not asked
        val session = FakeSession(snapshot = null)
        val r = handler(FakeTokens(ApiException(ApiErrorCode.TOKEN_INVALID, 401)), session).handle(target(), AlertAction.ESCALATE)
        assertEquals(AlertResult.OpenApp, r)
        assertTrue(session.performed.isEmpty())
    }

    // ---- T-415: the session acts in the company of the page ----

    private val orgB = "33333333-3333-4333-8333-333333333333"

    @Test
    fun theSessionActsInTheCompanyOfThePageForEveryButton() = runBlocking {
        // the token is refused (spent, expired): Ack, Escalate (level from the push) and Snooze go through the session, named orgB
        for (action in AlertAction.entries) {
            val session = FakeSession()
            val r = handler(FakeTokens(ApiException(ApiErrorCode.TOKEN_EXPIRED, 401)), session)
                .handle(target(level = 1, org = orgB), action)
            assertEquals("$action", AlertResult.Done(viaToken = false), r)
            assertEquals("$action", listOf<String?>(orgB), session.performedOrgs)
        }
        // no token at all, and no answer to the token (queued by the session): the same company
        val noToken = FakeSession()
        handler(FakeTokens(), noToken).handle(target(token = null, org = orgB), AlertAction.ACK)
        assertEquals(listOf<String?>(orgB), noToken.performedOrgs)
        val queued = FakeSession(outcome = ActionOutcome.Queued)
        assertEquals(AlertResult.Queued, handler(FakeTokens(ApiException(ApiErrorCode.NETWORK)), queued).handle(target(org = orgB), AlertAction.ACK))
        assertEquals(listOf<String?>(orgB), queued.performedOrgs)
    }

    @Test
    fun theLevelIsReadInTheCompanyOfThePage() = runBlocking {
        val session = FakeSession(snapshot = IncidentSnapshot(escalationLevel = 2, open = true))
        handler(FakeTokens(ApiException(ApiErrorCode.TOKEN_INVALID, 401)), session).handle(target(org = orgB), AlertAction.ESCALATE)
        assertEquals(listOf<String?>(orgB), session.lookupOrgs)
        assertEquals(listOf<String?>(orgB), session.performedOrgs)
        assertEquals(listOf<Any?>(AlertAction.ESCALATE, id, 2, 10), session.performed.single())
    }

    @Test
    fun aPageWithoutACompanyLeavesItToTheSession() = runBlocking {
        // a page of a server before T-415: no company is invented, the session uses the one chosen in the app
        val session = FakeSession()
        handler(FakeTokens(ApiException(ApiErrorCode.TOKEN_INVALID, 401)), session).handle(target(org = null), AlertAction.ESCALATE)
        assertEquals(listOf<String?>(null), session.lookupOrgs)
        assertEquals(listOf<String?>(null), session.performedOrgs)
    }

    @Test
    fun theCompanyOfThePageTravelsFromThePushToTheTarget() {
        val push = PushParser.parse(
            mapOf(
                "incident_id" to id, "number" to "147", "severity" to "critical", "title" to "t", "action_token" to "dz_ack_tok",
                "event" to "critical", "alert_title" to "a", "org_id" to orgB.uppercase(),
            ),
        ) as IncidentPush
        assertEquals(orgB, ActionTarget.of(push).org)
        // the company is not a secret, but the target still prints nothing of the page
        assertFalse(ActionTarget.of(push).toString().contains(orgB))
    }

    @Test
    fun withoutARegistrationTheOneUseTokenAloneMayEscalateWithoutALevel() = runBlocking {
        // the page is this account's, but the session may not act for it: no lookup, the token alone escalates (one use)
        val tokens = FakeTokens()
        val session = FakeSession()
        assertEquals(AlertResult.Done(viaToken = true), handler(tokens, session, device = null).handle(target(), AlertAction.ESCALATE))
        assertEquals(0, session.lookups)
        assertEquals(ActionBody.Escalate(null), tokens.sent.single().first.body)
    }
}
