package dev.dozor.auth

import androidx.annotation.StringRes
import dev.dozor.R
import dev.dozor.core.api.ApiErrorCode

/** Localized text per error code. The server's own message is never shown: clients switch on the code. */
@StringRes
fun ApiErrorCode.messageRes(): Int = when (this) {
    ApiErrorCode.INVALID_CREDENTIALS -> R.string.error_invalid_credentials
    ApiErrorCode.ACCOUNT_LOCKED -> R.string.error_account_locked
    ApiErrorCode.EMAIL_NOT_VERIFIED -> R.string.error_email_not_verified
    ApiErrorCode.EMAIL_TAKEN -> R.string.error_email_taken
    ApiErrorCode.PASSWORD_WEAK -> R.string.error_password_weak
    ApiErrorCode.PASSWORD_LEAKED -> R.string.error_password_leaked
    ApiErrorCode.INVALID_CODE -> R.string.error_invalid_code
    ApiErrorCode.CODE_EXPIRED -> R.string.error_code_expired
    ApiErrorCode.TOKEN_INVALID, ApiErrorCode.TOKEN_EXPIRED, ApiErrorCode.UNAUTHENTICATED -> R.string.error_session_expired
    ApiErrorCode.RATE_LIMITED -> R.string.error_rate_limited
    ApiErrorCode.NETWORK -> R.string.error_network
    ApiErrorCode.TIMEOUT -> R.string.error_timeout
    ApiErrorCode.UNAVAILABLE, ApiErrorCode.INTERNAL -> R.string.error_unavailable
    ApiErrorCode.REGION_MISMATCH -> R.string.error_region_mismatch
    ApiErrorCode.VALIDATION_FAILED -> R.string.error_validation
    else -> R.string.error_unknown
}

@StringRes
fun AuthValidation.Issue.messageRes(field: Field): Int = when (this) {
    AuthValidation.Issue.EMPTY -> R.string.issue_required
    AuthValidation.Issue.EMAIL_FORMAT -> R.string.issue_email_format
    AuthValidation.Issue.TOO_SHORT -> if (field == Field.PASSWORD) R.string.issue_password_short else R.string.issue_code_length
    AuthValidation.Issue.TOO_LONG -> R.string.issue_too_long
    AuthValidation.Issue.SAME_AS_EMAIL -> R.string.issue_password_same_email
    AuthValidation.Issue.INVALID_CHARS -> R.string.issue_invalid_chars
    AuthValidation.Issue.NOT_SIX_DIGITS -> R.string.issue_code_digits
}
