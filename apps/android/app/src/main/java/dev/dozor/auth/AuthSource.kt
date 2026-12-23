package dev.dozor.auth

import dev.dozor.core.api.ApiUser
import dev.dozor.core.api.MobileTokens

/** A signed-in session as the app uses it: the user plus the mobile tokens (the web cookie flow does not apply here). */
class AuthSession(val user: ApiUser, val tokens: MobileTokens) {
    override fun toString(): String = "AuthSession(user=$user)"
}

/** Answer of the password step: either a session, or "second factor needed" with the ticket that proves the first one. */
sealed interface LoginOutcome {
    class Authenticated(val session: AuthSession) : LoginOutcome {
        override fun toString(): String = "Authenticated"
    }

    class MfaRequired(val ticket: String) : LoginOutcome {
        override fun toString(): String = "MfaRequired"
    }
}

class MfaSetup(val otpauthUrl: String, val secret: String) {
    override fun toString(): String = "MfaSetup(***)"
}

/**
 * The auth API as the app sees it. Implementations: [HttpAuthSource] (the backend), [FakeAuthSource] (previews, unit
 * tests; compiled only into the `demo` flavor). Every failure is a [dev.dozor.core.api.ApiException].
 */
interface AuthSource {
    /** `POST /auth/signup`: a confirmation code goes to the email. */
    suspend fun signup(email: String, password: String)

    /** `POST /auth/verify-email`: the 6-digit email code; answers with a session. */
    suspend fun verifyEmail(email: String, code: String): AuthSession

    /** `POST /auth/login`. */
    suspend fun login(email: String, password: String): LoginOutcome

    /** `POST /auth/mfa` with the TOTP code. */
    suspend fun mfaWithCode(ticket: String, code: String): AuthSession

    /** `POST /auth/mfa` with a backup code. */
    suspend fun mfaWithBackupCode(ticket: String, backupCode: String): AuthSession

    /** `POST /auth/pairing` with the code of a checked QR payload ([PairingPayload]): single use, answers with a session. */
    suspend fun pair(code: String): AuthSession

    /** Exchanges the refresh token for new tokens (assumed endpoint, see README). Never needs a Bearer token. */
    suspend fun refresh(refreshToken: String): MobileTokens

    /** Revokes the session on the server (assumed endpoint; the refresh token is the credential, no Bearer). The caller has already cleared local state, so [region] (wire name) is the region of the session that ended: the revoke goes there, not to the sign-in picker's region. */
    suspend fun logout(refreshToken: String, region: String? = null)

    /** `POST /me/mfa/setup`: a new TOTP secret. Needs a signed-in session. */
    suspend fun mfaSetup(): MfaSetup

    /** `POST /me/mfa/enable`: confirms the code and returns the backup codes, once. */
    suspend fun mfaEnable(code: String): List<String>
}
