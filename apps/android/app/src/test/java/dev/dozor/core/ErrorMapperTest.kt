package dev.dozor.core

import dev.dozor.core.api.ATTEMPTS_LEFT_HEADER
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ErrorMapper
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ErrorMapperTest {
    private fun body(code: String, message: String = "m", field: String? = null): String {
        val f = if (field != null) ",\"field\":\"$field\"" else ""
        return "{\"error\":{\"code\":\"$code\",\"message\":\"$message\"$f}}"
    }

    @Test
    fun everyServerCodeMapsToItsEnum() {
        val wire = listOf(
            "validation_failed", "unauthenticated", "forbidden", "insufficient_scope", "env_scope_denied", "not_found", "conflict",
            "idempotency_conflict", "idempotency_in_progress", "rate_limited", "payload_too_large", "mfa_required", "invalid_code",
            "code_expired", "account_locked", "email_not_verified", "email_taken", "password_weak", "password_leaked",
            "invalid_credentials", "token_invalid", "token_expired", "slug_taken", "slug_reserved", "domain_not_verified",
            "limit_reached", "target_blocked", "dependency_cycle", "invalid_state", "region_mismatch", "unsupported", "unavailable", "internal",
        )
        for (w in wire) {
            val e = ErrorMapper.map(400, body(w))
            assertEquals(w, e.code.wire)
            assertNull("known code must not be kept raw: $w", e.rawCode)
        }
    }

    @Test
    fun codeWinsOverStatus() {
        val e = ErrorMapper.map(401, body("invalid_credentials"))
        assertEquals(ApiErrorCode.INVALID_CREDENTIALS, e.code)
        assertEquals(401, e.httpStatus)
    }

    @Test
    fun fieldAndServerMessageAreKept() {
        val e = ErrorMapper.map(422, body("validation_failed", "bad", "password"))
        assertEquals("password", e.field)
        assertEquals("bad", e.serverMessage)
    }

    @Test
    fun unknownCodeFromANewerServerFallsBackToTheStatusAndKeepsTheRawCode() {
        val e = ErrorMapper.map(503, body("brand_new_code"))
        assertEquals(ApiErrorCode.UNAVAILABLE, e.code)
        assertEquals("brand_new_code", e.rawCode)
        assertTrue(e.isRetryable)
    }

    @Test
    fun unknownCodeOnAnUnusualStatusIsUnknown() {
        assertEquals(ApiErrorCode.UNKNOWN, ErrorMapper.map(418, body("teapot")).code)
    }

    @Test
    fun missingOrBrokenBodyUsesTheStatus() {
        assertEquals(ApiErrorCode.UNAUTHENTICATED, ErrorMapper.map(401, null).code)
        assertEquals(ApiErrorCode.FORBIDDEN, ErrorMapper.map(403, "").code)
        assertEquals(ApiErrorCode.NOT_FOUND, ErrorMapper.map(404, "<html>nope</html>").code)
        assertEquals(ApiErrorCode.CONFLICT, ErrorMapper.map(409, "{").code)
        assertEquals(ApiErrorCode.PAYLOAD_TOO_LARGE, ErrorMapper.map(413, null).code)
        assertEquals(ApiErrorCode.VALIDATION_FAILED, ErrorMapper.map(422, null).code)
        assertEquals(ApiErrorCode.RATE_LIMITED, ErrorMapper.map(429, null).code)
        assertEquals(ApiErrorCode.INTERNAL, ErrorMapper.map(500, null).code)
        assertEquals(ApiErrorCode.UNAVAILABLE, ErrorMapper.map(502, null).code)
    }

    @Test
    fun jsonThatIsNotAnErrorEnvelopeFallsBack() {
        assertEquals(ApiErrorCode.INTERNAL, ErrorMapper.map(500, """{"ok":false}""").code)
        assertEquals(ApiErrorCode.INTERNAL, ErrorMapper.map(500, """{"error":"text"}""").code)
    }

    @Test
    fun retryAfterIsParsedAndCapped() {
        assertEquals(30L, ErrorMapper.map(429, body("rate_limited"), "30").retryAfterSeconds)
        assertEquals(86_400L, ErrorMapper.map(429, body("rate_limited"), "999999999").retryAfterSeconds)
        assertNull(ErrorMapper.map(429, body("rate_limited"), "Wed, 21 Oct 2026 07:28:00 GMT").retryAfterSeconds)
        assertNull(ErrorMapper.map(429, body("rate_limited"), "-5").retryAfterSeconds)
        assertNull(ErrorMapper.map(429, body("rate_limited"), null).retryAfterSeconds)
    }

    @Test
    fun theAttemptsLeftHeaderNameMatchesTheContract() {
        assertEquals("x-dozor-attempts-left", ATTEMPTS_LEFT_HEADER)
    }

    @Test
    fun attemptsLeftIsReadOnAWrongCode() {
        assertEquals(3, ErrorMapper.map(400, body("invalid_code"), null, "3").attemptsLeft)
        assertEquals(1, ErrorMapper.map(400, body("invalid_code", field = "body.backup_code"), null, "1").attemptsLeft)
        assertNull(ErrorMapper.map(400, body("invalid_code"), null, null).attemptsLeft)
    }

    @Test
    fun attemptsLeftIsIgnoredOnEveryOtherError() {
        for (code in listOf("account_locked", "invalid_credentials", "token_invalid", "validation_failed", "code_expired")) {
            assertNull(code, ErrorMapper.map(400, body(code), null, "3").attemptsLeft)
        }
        // A body without a code: the status fallback is never invalid_code, so nothing is shown.
        assertNull(ErrorMapper.map(400, null, null, "3").attemptsLeft)
        assertNull(ErrorMapper.map(400, body("brand_new_code"), null, "3").attemptsLeft)
    }

    @Test
    fun attemptsLeftPlainSmallIntegersAreRead() {
        assertEquals(0, ErrorMapper.parseAttemptsLeft("0"))
        assertEquals(4, ErrorMapper.parseAttemptsLeft("4"))
        assertEquals(4, ErrorMapper.parseAttemptsLeft("04"))
        assertEquals(19, ErrorMapper.parseAttemptsLeft("19"))
    }

    @Test
    fun attemptsLeftMaximumIsInclusiveAndOneMoreIsDropped() {
        assertEquals(20, ErrorMapper.parseAttemptsLeft("20"))
        assertNull(ErrorMapper.parseAttemptsLeft("21"))
        assertNull(ErrorMapper.parseAttemptsLeft("99"))
    }

    @Test
    fun attemptsLeftMissingOrBlankGivesNothing() {
        assertNull(ErrorMapper.parseAttemptsLeft(null))
        assertNull(ErrorMapper.parseAttemptsLeft(""))
        assertNull(ErrorMapper.parseAttemptsLeft(" "))
    }

    @Test
    fun attemptsLeftAnythingButPlainAsciiDigitsGivesNothing() {
        for (raw in listOf("-1", "+3", " 3", "3 ", "3.0", "3,5", "1e1", "0x3", "three", "NaN", "Infinity", "3\n", "4, 4", "\u0663", "\uFF13")) {
            assertNull(raw, ErrorMapper.parseAttemptsLeft(raw))
        }
    }

    @Test
    fun attemptsLeftOverLongValuesAreRejectedWithoutOverflow() {
        assertNull(ErrorMapper.parseAttemptsLeft("100"))
        assertNull(ErrorMapper.parseAttemptsLeft("000"))
        assertNull(ErrorMapper.parseAttemptsLeft("9".repeat(40)))
    }

    @Test
    fun retryableAndAuthFailureFlags() {
        assertTrue(ErrorMapper.map(429, null).isRetryable)
        assertTrue(ErrorMapper.map(503, null).isRetryable)
        assertFalse(ErrorMapper.map(422, null).isRetryable)
        assertFalse(ErrorMapper.map(401, body("invalid_credentials")).isRetryable)
        assertTrue(ErrorMapper.map(401, body("token_invalid")).isAuthFailure)
        assertTrue(ErrorMapper.map(401, null).isAuthFailure)
        assertFalse(ErrorMapper.map(403, null).isAuthFailure)
    }

    @Test
    fun exceptionMessageNeverCarriesTheBody() {
        val e = ErrorMapper.map(401, body("invalid_credentials", "secret-text-in-message"))
        assertFalse(e.message.orEmpty().contains("secret-text"))
    }

    @Test
    fun overlongServerTextIsTruncated() {
        val e = ErrorMapper.map(422, body("validation_failed", "x".repeat(5000)))
        assertEquals(300, e.serverMessage?.length)
    }
}
