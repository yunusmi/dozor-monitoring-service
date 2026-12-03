package dev.dozor.auth

/**
 * Client-side form rules, mirroring the contracts (auth/index.ts, common/session.ts, primitives.ts). They only save a
 * round trip: the server stays the judge (leaked-password and "not the email" checks are the server's too).
 */
object AuthValidation {
    const val EMAIL_MAX = 254
    const val PASSWORD_MIN = 12
    const val PASSWORD_MAX = 256
    const val CODE_LENGTH = 6
    const val BACKUP_CODE_MIN = 6
    const val BACKUP_CODE_MAX = 32

    enum class Issue { EMPTY, EMAIL_FORMAT, TOO_LONG, TOO_SHORT, SAME_AS_EMAIL, INVALID_CHARS, NOT_SIX_DIGITS }

    private val emailPattern = Regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]{2,}$")
    private val sixDigits = Regex("^\\d{6}$")

    /** The email is trimmed and lower-cased the way the form submits it. */
    fun normalizeEmail(raw: String): String = raw.trim().lowercase()

    fun email(raw: String): Issue? {
        val v = normalizeEmail(raw)
        return when {
            v.isEmpty() -> Issue.EMPTY
            v.length > EMAIL_MAX -> Issue.TOO_LONG
            !emailPattern.matches(v) -> Issue.EMAIL_FORMAT
            else -> null
        }
    }

    /** An existing password at sign-in: 1..256, never length-checked against the new-password minimum (old accounts). */
    fun loginPassword(password: String): Issue? = when {
        password.isEmpty() -> Issue.EMPTY
        password.length > PASSWORD_MAX -> Issue.TOO_LONG
        hasForbiddenChars(password) -> Issue.INVALID_CHARS
        else -> null
    }

    /** A new password at sign-up: 12..256 and not the email. */
    fun newPassword(password: String, email: String = ""): Issue? = when {
        password.isEmpty() -> Issue.EMPTY
        password.length < PASSWORD_MIN -> Issue.TOO_SHORT
        password.length > PASSWORD_MAX -> Issue.TOO_LONG
        hasForbiddenChars(password) -> Issue.INVALID_CHARS
        email.isNotBlank() && password.equals(email.trim(), ignoreCase = true) -> Issue.SAME_AS_EMAIL
        else -> null
    }

    /** The 6-digit code of the email or the authenticator app. Spaces around or inside ("123 456") are tolerated. */
    fun normalizeSixDigits(raw: String): String = raw.filter { !it.isWhitespace() }

    fun sixDigitCode(raw: String): Issue? {
        val v = normalizeSixDigits(raw)
        return when {
            v.isEmpty() -> Issue.EMPTY
            !sixDigits.matches(v) -> Issue.NOT_SIX_DIGITS
            else -> null
        }
    }

    fun normalizeBackupCode(raw: String): String = raw.trim()

    fun backupCode(raw: String): Issue? {
        val v = normalizeBackupCode(raw)
        return when {
            v.isEmpty() -> Issue.EMPTY
            v.length < BACKUP_CODE_MIN -> Issue.TOO_SHORT
            v.length > BACKUP_CODE_MAX -> Issue.TOO_LONG
            hasForbiddenChars(v) -> Issue.INVALID_CHARS
            else -> null
        }
    }

    /** NUL and other control characters never belong in a secret; lone surrogates are rejected by the server's text rule. */
    private fun hasForbiddenChars(value: String): Boolean = value.any { it.isISOControl() }
}
