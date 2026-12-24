package dev.dozor.core

import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.LoginRequest
import dev.dozor.core.api.Region
import dev.dozor.core.api.SessionResponse
import dev.dozor.core.api.TransportException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.builtins.serializer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class ApiClientTest {
    private fun client(
        transport: FakeTransport,
        token: String? = null,
        onUnauthorized: suspend (String?) -> Boolean = { false },
        keys: Iterator<String> = generateSequence(1) { it + 1 }.map { "key-$it" }.iterator(),
        accessToken: suspend () -> String? = { token },
    ) = ApiClient(
        config = { ApiConfig.forRegion(Region.EU) },
        transport = transport,
        newIdempotencyKey = { keys.next() },
        accessToken = accessToken,
        onUnauthorized = onUnauthorized,
    )

    private fun login(c: ApiClient, key: String? = null) = runBlocking {
        c.post("/api/v1/auth/login", LoginRequest("a@b.test", "pw"), LoginRequest.serializer(), SessionResponse.serializer(), authenticated = false, idempotencyKey = key)
    }

    @Test
    fun postGetsAnIdempotencyKeyAndGetDoesNot() {
        val t = FakeTransport { reply(200, SESSION_JSON) }
        val c = client(t)
        login(c)
        runBlocking { c.get("/api/v1/me", SessionResponse.serializer(), authenticated = false) }
        assertEquals("key-1", t.requests[0].headers["Idempotency-Key"])
        assertNull(t.requests[1].headers["Idempotency-Key"])
    }

    @Test
    fun callerKeyIsKeptAcrossUserRetries() {
        val t = FakeTransport { reply(200, SESSION_JSON) }
        val c = client(t)
        login(c, key = "mine")
        login(c, key = "mine")
        assertEquals(listOf("mine", "mine"), t.requests.map { it.headers["Idempotency-Key"] })
    }

    @Test
    fun urlIsTheRegionOriginPlusDescriptorPathAndBodyIsJson() {
        val t = FakeTransport { reply(200, SESSION_JSON) }
        login(client(t))
        val r = t.requests.single()
        assertEquals("https://app.dozor.run/api/v1/auth/login", r.url)
        assertEquals("POST", r.method)
        assertEquals("""{"email":"a@b.test","password":"pw"}""", r.body)
        assertEquals("application/json", r.headers["Accept"])
    }

    @Test
    fun putSendsTheBodyWithTheBearerAndAnIdempotencyKeyAndReadsTheAnswer() {
        val t = FakeTransport { reply(200, SESSION_JSON) }
        val answer = runBlocking {
            client(t, token = "tok").put("/api/v1/me", LoginRequest("a@b.test", "pw"), LoginRequest.serializer(), SessionResponse.serializer(), idempotencyKey = "k")
        }
        val r = t.requests.single()
        assertEquals("PUT", r.method)
        assertEquals("https://app.dozor.run/api/v1/me", r.url)
        assertEquals("""{"email":"a@b.test","password":"pw"}""", r.body)
        assertEquals("Bearer tok", r.headers["Authorization"])
        assertEquals("k", r.headers["Idempotency-Key"])
        assertNotNull(answer.user)
    }

    @Test
    fun unauthenticatedCallsNeverSendABearerToken() {
        val t = FakeTransport { reply(200, SESSION_JSON) }
        login(client(t, token = "secret-token"))
        assertFalse(t.requests.single().headers.containsKey("Authorization"))
    }

    @Test
    fun authenticatedCallsSendTheBearerToken() {
        val t = FakeTransport { reply(200, SESSION_JSON) }
        runBlocking { client(t, token = "tok").get("/api/v1/me", SessionResponse.serializer()) }
        assertEquals("Bearer tok", t.requests.single().headers["Authorization"])
    }

    @Test
    fun a401TriggersOneRefreshAndOneResendWithTheSameKey() {
        var current = "old"
        var calls = 0
        val t = FakeTransport { req ->
            calls += 1
            if (req.headers["Authorization"] == "Bearer old") reply(401, """{"error":{"code":"token_expired","message":"x"}}""") else reply(200, SESSION_JSON)
        }
        val c = client(t, accessToken = { current }, onUnauthorized = { rejected ->
            assertEquals("old", rejected)
            current = "new"
            true
        })
        runBlocking { c.post("/api/v1/me/mfa/enable", LoginRequest("a", "b"), LoginRequest.serializer(), SessionResponse.serializer()) }
        assertEquals(2, calls)
        assertEquals(t.requests[0].headers["Idempotency-Key"], t.requests[1].headers["Idempotency-Key"])
        assertEquals("Bearer new", t.requests[1].headers["Authorization"])
    }

    @Test
    fun aSecond401AfterRefreshIsNotRetriedAgain() {
        val t = FakeTransport { reply(401, """{"error":{"code":"unauthenticated","message":"x"}}""") }
        val c = client(t, token = "tok", onUnauthorized = { true })
        try {
            runBlocking { c.get("/api/v1/me", SessionResponse.serializer()) }
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.UNAUTHENTICATED, e.code)
        }
        assertEquals(2, t.requests.size)
    }

    @Test
    fun a401WithoutARefreshIsMappedAndNotResent() {
        val t = FakeTransport { reply(401, """{"error":{"code":"unauthenticated","message":"x"}}""") }
        val c = client(t, token = "tok", onUnauthorized = { false })
        try {
            runBlocking { c.get("/api/v1/me", SessionResponse.serializer()) }
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.UNAUTHENTICATED, e.code)
        }
        assertEquals(1, t.requests.size)
    }

    @Test
    fun a401OnAnUnauthenticatedCallNeverTriesToRefresh() {
        var asked = false
        val t = FakeTransport { reply(401, """{"error":{"code":"invalid_credentials","message":"x"}}""") }
        val c = client(t, onUnauthorized = { asked = true; true })
        try {
            login(c)
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.INVALID_CREDENTIALS, e.code)
        }
        assertFalse(asked)
    }

    @Test
    fun transportFailuresBecomeTypedErrors() {
        fun codeOf(kind: TransportException.Kind): ApiErrorCode {
            val c = client(FakeTransport { throw TransportException(kind) })
            try {
                login(c)
                fail()
            } catch (e: ApiException) {
                return e.code
            }
            throw AssertionError()
        }
        assertEquals(ApiErrorCode.TIMEOUT, codeOf(TransportException.Kind.TIMEOUT))
        assertEquals(ApiErrorCode.NETWORK, codeOf(TransportException.Kind.NETWORK))
        assertEquals(ApiErrorCode.RESPONSE_TOO_LARGE, codeOf(TransportException.Kind.TOO_LARGE))
    }

    @Test
    fun malformedSuccessBodyIsAMalformedResponseError() {
        val c = client(FakeTransport { reply(200, "<html>not json</html>") })
        try {
            login(c)
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.MALFORMED_RESPONSE, e.code)
        }
    }

    @Test
    fun missingRequiredFieldIsAMalformedResponseError() {
        val c = client(FakeTransport { reply(200, """{"tokens":null}""") })
        try {
            login(c)
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.MALFORMED_RESPONSE, e.code)
        }
    }

    @Test
    fun unknownKeysAreIgnoredAndNullNameIsKept() {
        val response = login(client(FakeTransport { reply(200, SESSION_JSON) }))
        assertNull(response.user.name)
        assertEquals("acc-1", response.tokens?.accessToken)
    }

    @Test
    fun retryAfterHeaderReachesTheError() {
        val c = client(FakeTransport { reply(429, "", mapOf("retry-after" to "12")) })
        try {
            login(c)
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.RATE_LIMITED, e.code)
            assertEquals(12L, e.retryAfterSeconds)
        }
    }

    @Test
    fun secretsNeverShowUpInToString() {
        val response = login(client(FakeTransport { reply(200, SESSION_JSON) }))
        assertFalse(response.tokens.toString().contains("acc-1"))
        assertFalse(LoginRequest("a@b.test", "hunter2").toString().contains("hunter2"))
        assertNotNull(response.tokens)
    }

    @Test
    fun postWithUnitSerializerTypeChecks() {
        // Guards the generic signature used for mutations without an answer body.
        val t = FakeTransport { reply(204) }
        runBlocking { client(t).postUnit("/api/v1/auth/logout", "x", String.serializer()) }
        assertTrue(t.requests.single().headers.containsKey("Idempotency-Key"))
    }
}
