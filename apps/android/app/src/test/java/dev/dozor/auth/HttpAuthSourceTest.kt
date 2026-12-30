package dev.dozor.auth

import dev.dozor.core.FakeTransport
import dev.dozor.core.SESSION_JSON
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.Region
import dev.dozor.core.reply
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class HttpAuthSourceTest {
    private fun source(t: FakeTransport) = HttpAuthSource(ApiClient(config = { ApiConfig.forRegion(Region.RU) }, transport = t, accessToken = { "tok" }))

    @Test
    fun loginAnsweringASessionAuthenticates() = runBlocking {
        val t = FakeTransport { reply(200, SESSION_JSON) }
        val outcome = source(t).login("a@b.test", "pw")
        assertTrue(outcome is LoginOutcome.Authenticated)
        assertEquals("https://app.dozor.run/api/v1/auth/login", t.requests.single().url)
        assertFalse(t.requests.single().headers.containsKey("Authorization"))
    }

    @Test
    fun loginSendsOnlyEmailAndPasswordNeverRemember() = runBlocking {
        // `remember` is the web form's "Запомнить на 30 дней" (a longer cookie); the apps keep their refresh token instead (T-162, T-230).
        val t = FakeTransport { reply(200, SESSION_JSON) }
        source(t).login("a@b.test", "pw")
        assertEquals("""{"email":"a@b.test","password":"pw"}""", t.requests.single().body)
        assertFalse(t.requests.single().body.orEmpty().contains("remember"))
    }

    @Test
    fun loginAskingForMfaCarriesTheTicket() = runBlocking {
        val t = FakeTransport { reply(200, """{"mfa_required":true,"mfa_ticket":"tk-1"}""") }
        val outcome = source(t).login("a@b.test", "pw") as LoginOutcome.MfaRequired
        assertEquals("tk-1", outcome.ticket)
    }

    @Test
    fun mfaRequiredWithoutATicketIsMalformed() {
        val t = FakeTransport { reply(200, """{"mfa_required":true}""") }
        try {
            runBlocking { source(t).login("a@b.test", "pw") }
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.MALFORMED_RESPONSE, e.code)
        }
    }

    @Test
    fun aSessionWithoutTokensIsRejectedBecauseTheWebCookieFlowDoesNotApply() {
        val t = FakeTransport { reply(200, """{"user":{"id":"u","email":"a@b.test","name":null,"locale":"ru","timezone":"UTC"}}""") }
        try {
            runBlocking { source(t).verifyEmail("a@b.test", "123456") }
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.MALFORMED_RESPONSE, e.code)
        }
    }

    @Test
    fun mfaSendsExactlyOneOfCodeOrBackupCode() = runBlocking {
        val t = FakeTransport { reply(200, SESSION_JSON) }
        val s = source(t)
        s.mfaWithCode("tk", "123456")
        s.mfaWithBackupCode("tk", "abcd-efgh")
        assertEquals("""{"ticket":"tk","code":"123456"}""", t.requests[0].body)
        assertEquals("""{"ticket":"tk","backup_code":"abcd-efgh"}""", t.requests[1].body)
        assertTrue(t.requests.all { it.url.endsWith("/api/v1/auth/mfa") })
    }

    private fun mfaFailure(t: FakeTransport, backup: Boolean = false): ApiException =
        try {
            runBlocking { if (backup) source(t).mfaWithBackupCode("tk", "abcd-efgh") else source(t).mfaWithCode("tk", "000000") }
            throw AssertionError("expected a failure")
        } catch (e: ApiException) {
            e
        }

    @Test
    fun aWrongSecondFactorCarriesTheTriesLeftFromTheHeader() {
        val wrongTotp = FakeTransport {
            reply(400, """{"error":{"code":"invalid_code","message":"x","field":"body.code"}}""", mapOf("x-dozor-attempts-left" to "3"))
        }
        val e = mfaFailure(wrongTotp)
        assertEquals(ApiErrorCode.INVALID_CODE, e.code)
        assertEquals(3, e.attemptsLeft)

        val wrongBackup = FakeTransport {
            reply(400, """{"error":{"code":"invalid_code","message":"x","field":"body.backup_code"}}""", mapOf("x-dozor-attempts-left" to "1"))
        }
        assertEquals(1, mfaFailure(wrongBackup, backup = true).attemptsLeft)
    }

    @Test
    fun aWrongSecondFactorWithoutOrWithABadHeaderHasNoCount() {
        val none = FakeTransport { reply(400, """{"error":{"code":"invalid_code","message":"x"}}""") }
        assertNull(mfaFailure(none).attemptsLeft)
        val bad = FakeTransport { reply(400, """{"error":{"code":"invalid_code","message":"x"}}""", mapOf("x-dozor-attempts-left" to "-1")) }
        assertNull(mfaFailure(bad).attemptsLeft)
    }

    @Test
    fun aLockNeverShowsACountAndKeepsRetryAfter() {
        val t = FakeTransport {
            reply(423, """{"error":{"code":"account_locked","message":"x"}}""", mapOf("retry-after" to "900", "x-dozor-attempts-left" to "0"))
        }
        val e = mfaFailure(t)
        assertEquals(ApiErrorCode.ACCOUNT_LOCKED, e.code)
        assertNull(e.attemptsLeft)
        assertEquals(900L, e.retryAfterSeconds)
    }

    @Test
    fun serverErrorsSurfaceAsTypedErrors() {
        val t = FakeTransport { reply(401, """{"error":{"code":"invalid_credentials","message":"x"}}""") }
        try {
            runBlocking { source(t).login("a@b.test", "pw") }
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.INVALID_CREDENTIALS, e.code)
        }
    }

    @Test
    fun mfaSetupAndEnableAreAuthenticatedMutations() = runBlocking {
        val t = FakeTransport { req ->
            if (req.url.endsWith("/setup")) reply(200, """{"otpauth_url":"otpauth://totp/x?secret=S","secret":"S"}""")
            else reply(200, """{"backup_codes":["c1c1c1","c2c2c2"]}""")
        }
        val s = source(t)
        assertEquals("S", s.mfaSetup().secret)
        assertEquals(listOf("c1c1c1", "c2c2c2"), s.mfaEnable("123456"))
        for (r in t.requests) {
            assertEquals("Bearer tok", r.headers["Authorization"])
            assertTrue(r.headers.containsKey("Idempotency-Key"))
        }
    }

    @Test
    fun refreshReturnsNewTokensAndNeverSendsABearer() = runBlocking {
        val t = FakeTransport { reply(200, """{"tokens":{"access_token":"a2","refresh_token":"r2","expires_in":900}}""") }
        val tokens = source(t).refresh("r1")
        assertEquals("a2", tokens.accessToken)
        assertEquals("""{"refresh_token":"r1"}""", t.requests.single().body)
        assertFalse(t.requests.single().headers.containsKey("Authorization"))
    }

    @Test
    fun refreshWithoutTokensIsMalformed() {
        val t = FakeTransport { reply(200, "{}") }
        try {
            runBlocking { source(t).refresh("r1") }
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.MALFORMED_RESPONSE, e.code)
        }
    }

    @Test
    fun logoutUsesTheRefreshTokenAsTheCredentialAndAccepts204() = runBlocking {
        val t = FakeTransport { reply(204) }
        source(t).logout("r1")
        assertEquals("""{"refresh_token":"r1"}""", t.requests.single().body)
        assertFalse(t.requests.single().headers.containsKey("Authorization")) // local tokens are already gone
    }

    @Test
    fun logoutGoesToTheRegionOfTheEndedSessionNotTheDefaultOne() = runBlocking {
        val t = FakeTransport { reply(204) }
        source(t).logout("r1", "eu") // the source's default config is RU
        assertEquals("https://app.dozor.run/api/v1/auth/logout", t.requests.single().url)
    }

    @Test
    fun legacyRegionOnLogoutKeepsTheOriginalInstallation() = runBlocking {
        val t = FakeTransport { reply(204) }
        val server = ApiConfig.https("https://team.example.org:8443")
        val source = HttpAuthSource(ApiClient(config = { server }, transport = t))
        source.logout("r1", "eu")
        assertEquals("https://team.example.org:8443/api/v1/auth/logout", t.requests.single().url)
    }

    @Test
    fun logoutWithoutARegionUsesTheDefaultConfig() = runBlocking {
        val t = FakeTransport { reply(204) }
        source(t).logout("r1")
        assertEquals("https://app.dozor.run/api/v1/auth/logout", t.requests.single().url)
    }
}
