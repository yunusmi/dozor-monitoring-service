package dev.dozor.auth

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class FakeAuthSourceTest {
    private val fake = FakeAuthSource()

    private fun failsWith(code: ApiErrorCode, block: suspend () -> Unit) {
        try {
            runBlocking { block() }
            fail("expected $code")
        } catch (e: ApiException) {
            assertEquals(code, e.code)
        }
    }

    @Test
    fun demoAccountSignsStraightIn() = runBlocking {
        val outcome = fake.login(FakeAuthSource.DEMO_EMAIL, FakeAuthSource.DEMO_PASSWORD)
        outcome as LoginOutcome.Authenticated
        assertEquals(FakeAuthSource.DEMO_EMAIL, outcome.session.user.email)
        assertTrue(outcome.session.tokens.accessToken.isNotEmpty())
    }

    @Test
    fun wrongPasswordAndUnknownEmailLookTheSame() {
        failsWith(ApiErrorCode.INVALID_CREDENTIALS) { fake.login(FakeAuthSource.DEMO_EMAIL, "nope nope nope") }
        failsWith(ApiErrorCode.INVALID_CREDENTIALS) { fake.login("ghost@acme.test", FakeAuthSource.DEMO_PASSWORD) }
    }

    @Test
    fun mfaAccountNeedsTheSecondFactorWithTotpOrBackupCode() = runBlocking {
        val outcome = fake.login(FakeAuthSource.MFA_EMAIL, FakeAuthSource.DEMO_PASSWORD)
        outcome as LoginOutcome.MfaRequired
        failsWith(ApiErrorCode.INVALID_CODE) { fake.mfaWithCode(outcome.ticket, "000000") }
        failsWith(ApiErrorCode.INVALID_CODE) { fake.mfaWithBackupCode(outcome.ticket, "wrong-backup") }
        val viaTotp = fake.mfaWithCode(outcome.ticket, FakeAuthSource.TOTP_CODE)
        val viaBackup = fake.mfaWithBackupCode(outcome.ticket, FakeAuthSource.BACKUP_CODE)
        assertEquals(FakeAuthSource.MFA_EMAIL, viaTotp.user.email)
        assertNotEquals(viaTotp.tokens.accessToken, viaBackup.tokens.accessToken)
    }

    private fun caught(block: suspend () -> Unit): ApiException =
        try {
            runBlocking { block() }
            throw AssertionError("expected a failure")
        } catch (e: ApiException) {
            e
        }

    private fun mfaTicket(): String = runBlocking {
        (fake.login(FakeAuthSource.MFA_EMAIL, FakeAuthSource.DEMO_PASSWORD) as LoginOutcome.MfaRequired).ticket
    }

    @Test
    fun wrongSecondFactorsCountDownThenLockLikeTheServer() {
        val ticket = mfaTicket()
        val lefts = (1 until FakeAuthSource.MFA_MAX_FAILURES).map { i ->
            val e = caught { if (i % 2 == 0) fake.mfaWithBackupCode(ticket, "wrong") else fake.mfaWithCode(ticket, "000000") }
            assertEquals(ApiErrorCode.INVALID_CODE, e.code)
            assertEquals(400, e.httpStatus)
            e.attemptsLeft
        }
        assertEquals(listOf(4, 3, 2, 1), lefts) // TOTP and backup codes share one counter
        val lock = caught { fake.mfaWithCode(ticket, "000000") }
        assertEquals(ApiErrorCode.ACCOUNT_LOCKED, lock.code)
        assertEquals(423, lock.httpStatus)
        assertNull(lock.attemptsLeft)
        assertEquals(FakeAuthSource.MFA_LOCK_SECONDS, lock.retryAfterSeconds)
        // A lock refuses even the right code.
        assertEquals(ApiErrorCode.ACCOUNT_LOCKED, caught { fake.mfaWithCode(ticket, FakeAuthSource.TOTP_CODE) }.code)
    }

    @Test
    fun aRightSecondFactorResetsTheCounter() = runBlocking {
        val ticket = mfaTicket()
        repeat(3) { caught { fake.mfaWithCode(ticket, "000000") } }
        fake.mfaWithCode(ticket, FakeAuthSource.TOTP_CODE)
        assertEquals(4, caught { fake.mfaWithCode(ticket, "000000") }.attemptsLeft)
    }

    @Test
    fun aForgedTicketIsRejected() {
        failsWith(ApiErrorCode.TOKEN_INVALID) { fake.mfaWithCode("made-up", FakeAuthSource.TOTP_CODE) }
        failsWith(ApiErrorCode.TOKEN_INVALID) { fake.mfaWithCode("fake-ticket:ghost@acme.test", FakeAuthSource.TOTP_CODE) }
    }

    @Test
    fun signupThenEmailCodeGivesASession() = runBlocking {
        fake.signup("new@acme.test", "a-long-enough-password")
        failsWith(ApiErrorCode.EMAIL_NOT_VERIFIED) { fake.login("new@acme.test", "a-long-enough-password") }
        failsWith(ApiErrorCode.INVALID_CODE) { fake.verifyEmail("new@acme.test", "000000") }
        val session = fake.verifyEmail("new@acme.test", FakeAuthSource.EMAIL_CODE)
        assertEquals("new@acme.test", session.user.email)
        assertTrue(fake.login("new@acme.test", "a-long-enough-password") is LoginOutcome.Authenticated)
    }

    @Test
    fun signupRejectsTakenEmailAndWeakPassword() {
        failsWith(ApiErrorCode.EMAIL_TAKEN) { fake.signup(FakeAuthSource.DEMO_EMAIL, "a-long-enough-password") }
        failsWith(ApiErrorCode.PASSWORD_WEAK) { fake.signup("x@acme.test", "short") }
    }

    @Test
    fun refreshRotatesAndAnOldRefreshTokenDies() = runBlocking {
        val session = (fake.login(FakeAuthSource.DEMO_EMAIL, FakeAuthSource.DEMO_PASSWORD) as LoginOutcome.Authenticated).session
        val next = fake.refresh(session.tokens.refreshToken)
        assertNotEquals(session.tokens.refreshToken, next.refreshToken)
        failsWith(ApiErrorCode.TOKEN_INVALID) { fake.refresh(session.tokens.refreshToken) }
        fake.refresh(next.refreshToken)
        Unit
    }

    @Test
    fun logoutKillsTheRefreshToken() = runBlocking {
        val session = (fake.login(FakeAuthSource.DEMO_EMAIL, FakeAuthSource.DEMO_PASSWORD) as LoginOutcome.Authenticated).session
        fake.logout(session.tokens.refreshToken)
        failsWith(ApiErrorCode.TOKEN_INVALID) { fake.refresh(session.tokens.refreshToken) }
    }

    @Test
    fun mfaSetupThenEnableReturnsBackupCodes() = runBlocking {
        val setup = fake.mfaSetup()
        assertTrue(setup.otpauthUrl.startsWith("otpauth://totp/"))
        failsWith(ApiErrorCode.INVALID_CODE) { fake.mfaEnable("000000") }
        val codes = fake.mfaEnable(FakeAuthSource.TOTP_CODE)
        assertEquals(8, codes.size)
        assertEquals(codes.size, codes.toSet().size)
    }

    @Test
    fun failNextWithInjectsOneErrorOnly() = runBlocking {
        fake.failNextWith = ApiException(ApiErrorCode.NETWORK)
        failsWith(ApiErrorCode.NETWORK) { fake.login(FakeAuthSource.DEMO_EMAIL, FakeAuthSource.DEMO_PASSWORD) }
        assertTrue(fake.login(FakeAuthSource.DEMO_EMAIL, FakeAuthSource.DEMO_PASSWORD) is LoginOutcome.Authenticated)
    }

    @Test
    fun callsAreRecordedWithoutArguments() = runBlocking {
        fake.login(FakeAuthSource.DEMO_EMAIL, FakeAuthSource.DEMO_PASSWORD)
        assertEquals(listOf("login"), fake.calls)
    }

    @Test
    fun noSecretInToString() = runBlocking {
        val outcome = fake.login(FakeAuthSource.DEMO_EMAIL, FakeAuthSource.DEMO_PASSWORD) as LoginOutcome.Authenticated
        assertTrue(!outcome.session.toString().contains("fake-access"))
        assertTrue(!fake.mfaSetup().toString().contains(FakeAuthSource.TOTP_SECRET))
    }
}
