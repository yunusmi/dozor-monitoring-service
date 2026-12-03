package dev.dozor.core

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
