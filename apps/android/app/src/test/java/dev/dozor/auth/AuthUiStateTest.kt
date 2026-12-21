package dev.dozor.auth

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AuthUiStateTest {
    private val mfa = AuthUiState(step = AuthStep.Mfa("tk"))

    @Test
    fun aWrongCodeKeepsTheTriesLeftTheServerReported() {
        val s = mfa.started().failedWith(ApiException(ApiErrorCode.INVALID_CODE, 400, attemptsLeft = 3))
        assertEquals(ApiErrorCode.INVALID_CODE, s.error)
        assertEquals(3, s.attemptsLeft)
        assertFalse(s.busy)
    }

    @Test
    fun aWrongCodeWithoutAUsableHeaderShowsNoCounter() {
        val s = mfa.started().failedWith(ApiException(ApiErrorCode.INVALID_CODE, 400))
        assertEquals(ApiErrorCode.INVALID_CODE, s.error)
        assertNull(s.attemptsLeft)
    }

    @Test
    fun noOtherErrorCarriesACounterEvenIfOneWasSet() {
        for (code in listOf(ApiErrorCode.ACCOUNT_LOCKED, ApiErrorCode.TOKEN_INVALID, ApiErrorCode.NETWORK, ApiErrorCode.RATE_LIMITED)) {
            val s = mfa.started().failedWith(ApiException(code, 423, attemptsLeft = 2))
            assertEquals(code, s.error)
            assertNull(code.name, s.attemptsLeft)
        }
    }

    @Test
    fun theNextTryClearsTheOldCounter() {
        val failed = mfa.failedWith(ApiException(ApiErrorCode.INVALID_CODE, 400, attemptsLeft = 2))
        val again = failed.started()
        assertTrue(again.busy)
        assertNull(again.error)
        assertNull(again.attemptsLeft)
    }

    @Test
    fun aLockAfterAWrongCodeReplacesTheCounter() {
        val s = mfa.failedWith(ApiException(ApiErrorCode.INVALID_CODE, 400, attemptsLeft = 1))
            .started()
            .failedWith(ApiException(ApiErrorCode.ACCOUNT_LOCKED, 423, retryAfterSeconds = 900))
        assertEquals(ApiErrorCode.ACCOUNT_LOCKED, s.error)
        assertNull(s.attemptsLeft)
    }

    @Test
    fun localValidationClearsTheOldCounter() {
        val failed = mfa.failedWith(ApiException(ApiErrorCode.INVALID_CODE, 400, attemptsLeft = 4))
        val s = failed.rejected(mapOf(Field.CODE to AuthValidation.Issue.NOT_SIX_DIGITS))
        assertNull(s.error)
        assertNull(s.attemptsLeft)
        assertEquals(AuthValidation.Issue.NOT_SIX_DIGITS, s.issues[Field.CODE])
    }
}
