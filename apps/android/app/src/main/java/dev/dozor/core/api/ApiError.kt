package dev.dozor.core.api

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/**
 * Error codes of the server (contracts: common/errors.ts, ERROR_CODES) plus the client-side ones.
 * Clients switch on the code, never on the message: the message is for logs, the UI uses localized strings.
 */
enum class ApiErrorCode(val wire: String?) {
    VALIDATION_FAILED("validation_failed"),
    UNAUTHENTICATED("unauthenticated"),
    FORBIDDEN("forbidden"),
    INSUFFICIENT_SCOPE("insufficient_scope"),
    ENV_SCOPE_DENIED("env_scope_denied"),
    NOT_FOUND("not_found"),
    CONFLICT("conflict"),
    IDEMPOTENCY_CONFLICT("idempotency_conflict"),
    IDEMPOTENCY_IN_PROGRESS("idempotency_in_progress"),
    RATE_LIMITED("rate_limited"),
    PAYLOAD_TOO_LARGE("payload_too_large"),
    MFA_REQUIRED("mfa_required"),
    INVALID_CODE("invalid_code"),
    CODE_EXPIRED("code_expired"),
    ACCOUNT_LOCKED("account_locked"),
    EMAIL_NOT_VERIFIED("email_not_verified"),
    EMAIL_TAKEN("email_taken"),
    PASSWORD_WEAK("password_weak"),
    PASSWORD_LEAKED("password_leaked"),
    INVALID_CREDENTIALS("invalid_credentials"),
    TOKEN_INVALID("token_invalid"),
    TOKEN_EXPIRED("token_expired"),
    SLUG_TAKEN("slug_taken"),
    SLUG_RESERVED("slug_reserved"),
    DOMAIN_NOT_VERIFIED("domain_not_verified"),
    LIMIT_REACHED("limit_reached"),
    TARGET_BLOCKED("target_blocked"),
    DEPENDENCY_CYCLE("dependency_cycle"),
    INVALID_STATE("invalid_state"),
    REGION_MISMATCH("region_mismatch"),
    UNSUPPORTED("unsupported"),
    UNAVAILABLE("unavailable"),
    INTERNAL("internal"),

    // Client-side, never on the wire.
    NETWORK(null),
    TIMEOUT(null),
    RESPONSE_TOO_LARGE(null),
    MALFORMED_RESPONSE(null),

    /** A code a newer server sent that this release does not know (the server list grows; old apps stay in the field). */
    UNKNOWN(null);

    companion object {
        private val byWire = entries.filter { it.wire != null }.associateBy { it.wire!! }
        fun fromWire(value: String?): ApiErrorCode? = value?.let { byWire[it] }
    }
}

/**
 * The only exception the API layer throws (besides cancellation).
 * `message` carries the code and status only: never the body, the URL query or anything the user typed.
 */
class ApiException(
    val code: ApiErrorCode,
    val httpStatus: Int = 0,
    /** Server-provided text: for logs only, never shown (the UI is localized by code). */
    val serverMessage: String? = null,
    /** Dotted request field the error is about, when the server names one. */
    val field: String? = null,
    /** The wire code when it is not in [ApiErrorCode] (unknown to this release). */
    val rawCode: String? = null,
    val retryAfterSeconds: Long? = null,
    cause: Throwable? = null,
    /** Tries left after a wrong second factor ([ATTEMPTS_LEFT_HEADER]); set only on [ApiErrorCode.INVALID_CODE], null when unknown. */
    val attemptsLeft: Int? = null,
) : Exception("api error: ${code.name} (HTTP $httpStatus)", cause) {

    /** A repeat of the same request may succeed without the user changing anything. */
    val isRetryable: Boolean
        get() = when (code) {
            ApiErrorCode.RATE_LIMITED,
            ApiErrorCode.UNAVAILABLE,
            ApiErrorCode.NETWORK,
            ApiErrorCode.TIMEOUT,
            ApiErrorCode.IDEMPOTENCY_IN_PROGRESS,
            -> true
            else -> false
        }

    /** The credentials or tokens are not accepted: the session cannot be continued with them. */
    val isAuthFailure: Boolean
        get() = code == ApiErrorCode.UNAUTHENTICATED || code == ApiErrorCode.TOKEN_INVALID || code == ApiErrorCode.TOKEN_EXPIRED
}

@Serializable
private data class ErrorEnvelope(val error: ErrorBody? = null)

@Serializable
private data class ErrorBody(val code: String? = null, val message: String? = null, val field: String? = null)

/**
 * Tries left after a wrong second factor (T-162, DECISIONS 2026-12-05): a response header of the `invalid_code` answer, never a
 * field of the error body. Lower-case, as the transport keys headers (contracts: ATTEMPTS_LEFT_HEADER). A lock answers 423
 * `account_locked` with `Retry-After` instead.
 */
const val ATTEMPTS_LEFT_HEADER = "x-dozor-attempts-left"

/** `{error:{code,message,field?}}` plus the HTTP status to a typed [ApiException]. Pure: unit-tested. */
object ErrorMapper {
    private val json = Json { ignoreUnknownKeys = true; isLenient = false }

    /** The most tries a person can be told about (same as the web); anything larger is not a counter of this server. */
    const val ATTEMPTS_LEFT_MAX = 20

    private val PLAIN_SMALL_INT = Regex("^[0-9]{1,2}$")

    fun map(status: Int, body: String?, retryAfterHeader: String? = null, attemptsLeftHeader: String? = null): ApiException {
        val parsed = parseBody(body)
        val known = ApiErrorCode.fromWire(parsed?.code)
        val code = known ?: fallbackFor(status)
        return ApiException(
            code = code,
            httpStatus = status,
            serverMessage = parsed?.message?.take(300),
            field = parsed?.field?.take(200),
            rawCode = if (known == null) parsed?.code?.take(64) else null,
            retryAfterSeconds = parseRetryAfter(retryAfterHeader),
            // Only the wrong-code answer carries a counter; on any other error the header means nothing to the person.
            attemptsLeft = if (code == ApiErrorCode.INVALID_CODE) parseAttemptsLeft(attemptsLeftHeader) else null,
        )
    }

    /**
     * Same rule as the web's `attemptsLeftOf`: only one or two ASCII digits up to [ATTEMPTS_LEFT_MAX] count; a missing, blank,
     * signed, spaced, non-ASCII or absurd value gives null and nothing is shown, never a guess.
     */
    fun parseAttemptsLeft(value: String?): Int? {
        if (value == null || !PLAIN_SMALL_INT.matches(value)) return null
        val left = value.toInt()
        return if (left <= ATTEMPTS_LEFT_MAX) left else null
    }

    /** Status to a code when the body gives none this release knows. */
    fun fallbackFor(status: Int): ApiErrorCode = when (status) {
        400, 422 -> ApiErrorCode.VALIDATION_FAILED
        401 -> ApiErrorCode.UNAUTHENTICATED
        403 -> ApiErrorCode.FORBIDDEN
        404 -> ApiErrorCode.NOT_FOUND
        409 -> ApiErrorCode.CONFLICT
        413 -> ApiErrorCode.PAYLOAD_TOO_LARGE
        429 -> ApiErrorCode.RATE_LIMITED
        502, 503, 504 -> ApiErrorCode.UNAVAILABLE
        in 500..599 -> ApiErrorCode.INTERNAL
        else -> ApiErrorCode.UNKNOWN
    }

    /** Seconds form only (`Retry-After: 30`); the HTTP-date form is ignored. Capped at one day. */
    fun parseRetryAfter(value: String?): Long? {
        val seconds = value?.trim()?.toLongOrNull() ?: return null
        return if (seconds < 0) null else seconds.coerceAtMost(86_400)
    }

    private fun parseBody(body: String?): ErrorBody? {
        if (body.isNullOrBlank()) return null
        return try {
            json.decodeFromString<ErrorEnvelope>(body).error
        } catch (e: Exception) {
            null
        }
    }
}
