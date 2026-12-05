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
        assertEquals("https://ru.dozor.dev/api/v1/incidents/$id/escalate", r.url)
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

    // ---- the handler: token first, then the session ----

    private class FakeTokens(var fail: ApiException? = null) : TokenActionSender {
        val sent = ArrayList<Pair<ActionRequest, String>>()
        override suspend fun send(request: ActionRequest, token: String, idempotencyKey: String) {
            sent += request to token
            fail?.let { throw it }
        }
    }

    private class FakeSession(
        var signedIn: Boolean = true,
        var snapshot: IncidentSnapshot? = IncidentSnapshot(escalationLevel = 1, open = true),
        var outcome: ActionOutcome = ActionOutcome.Sent,
    ) : SessionActions {
        val performed = ArrayList<List<Any?>>()
        var lookups = 0
        override suspend fun signedIn() = signedIn
        override suspend fun lookup(incidentId: String): IncidentSnapshot {
            lookups++
            return snapshot ?: throw ApiException(ApiErrorCode.NETWORK)
        }
        override suspend fun perform(action: AlertAction, incidentId: String, expectLevel: Int?, snoozeMinutes: Int): ActionOutcome {
            performed += listOf(action, incidentId, expectLevel, snoozeMinutes)
            return outcome
        }
    }

    private fun target(token: String? = "dz_ack_tok", level: Int? = null) = ActionTarget(id, 147, token, level)

    private fun handler(tokens: FakeTokens, session: FakeSession, spent: SpentTokens = HashedSpentTokens()) =
        AlertActionHandler(tokens, session, spent, newKey = { "key" })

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
    fun aRefusedTokenFallsBackToTheSession() = runBlocking {
        for (code in listOf(ApiErrorCode.TOKEN_INVALID, ApiErrorCode.TOKEN_EXPIRED)) {
            val session = FakeSession()
            val r = handler(FakeTokens(ApiException(code, 401)), session).handle(target(), AlertAction.ACK)
            assertEquals(AlertResult.Done(viaToken = false), r)
            assertEquals(listOf<Any?>(AlertAction.ACK, id, null, 10), session.performed.single())
        }
    }

    @Test
    fun aRefusedTokenWithNobodySignedInAsksToSignIn() = runBlocking {
        val r = handler(FakeTokens(ApiException(ApiErrorCode.TOKEN_EXPIRED, 401)), FakeSession(signedIn = false)).handle(target(), AlertAction.SNOOZE)
        assertEquals(AlertResult.SignInNeeded, r)
    }

    @Test
    fun noAnswerGoesToTheSessionsQueue() = runBlocking {
        val session = FakeSession(outcome = ActionOutcome.Queued)
        val r = handler(FakeTokens(ApiException(ApiErrorCode.NETWORK)), session).handle(target(), AlertAction.ACK)
        assertEquals(AlertResult.Queued, r)
        assertEquals(1, session.performed.size)
    }

    @Test
    fun noAnswerAndNoSessionIsOffline() = runBlocking {
        val r = handler(FakeTokens(ApiException(ApiErrorCode.TIMEOUT)), FakeSession(signedIn = false)).handle(target(), AlertAction.ACK)
        assertEquals(AlertResult.Offline, r)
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
    fun noTokenAndNoSession() = runBlocking {
        assertEquals(AlertResult.SignInNeeded, handler(FakeTokens(), FakeSession(signedIn = false)).handle(target(token = null), AlertAction.ACK))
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

    @Test
    fun signedOutTheOneUseTokenAloneMayEscalateWithoutALevel() = runBlocking {
        val tokens = FakeTokens()
        val session = FakeSession(signedIn = false)
        assertEquals(AlertResult.Done(viaToken = true), handler(tokens, session).handle(target(), AlertAction.ESCALATE))
        assertEquals(0, session.lookups)
        assertEquals(ActionBody.Escalate(null), tokens.sent.single().first.body)
    }
}
