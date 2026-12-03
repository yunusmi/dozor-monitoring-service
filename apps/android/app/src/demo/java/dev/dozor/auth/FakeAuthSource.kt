package dev.dozor.auth

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiUser
import dev.dozor.core.api.MobileTokens
import kotlinx.coroutines.delay

/**
 * In-memory stand-in for the backend: previews, unit tests and the `demo` flavor. Deterministic, no network, no clock.
 * Demo accounts (all passwords are fake, for this class only):
 *  - [DEMO_EMAIL] / [DEMO_PASSWORD]: signs straight in;
 *  - [MFA_EMAIL] / [DEMO_PASSWORD]: asks for the second factor ([TOTP_CODE] or [BACKUP_CODE]);
 *  - any new email: sign-up works, the email code is [EMAIL_CODE].
 */
class FakeAuthSource(
    /** Simulated latency, so busy states are visible in the demo. Zero in tests. */
    private val latencyMillis: Long = 0,
) : AuthSource {

    private class Account(val user: ApiUser, val password: String, val mfa: Boolean, var verified: Boolean)

    private val accounts = HashMap<String, Account>()
    private val liveRefreshTokens = HashSet<String>()
    private var counter = 0

    /** Test hook: when set, the next call fails with it (once). */
    var failNextWith: ApiException? = null

    /** What the fake received: lets tests assert on the flow without a mock library. Never holds secrets. */
    val calls = ArrayList<String>()

    var mfaEnabledForCurrentUser = false
        private set

    init {
        add(DEMO_EMAIL, DEMO_PASSWORD, mfa = false, name = "Аня Ковалёва")
        add(MFA_EMAIL, DEMO_PASSWORD, mfa = true, name = "Борис Петров")
    }

    private fun add(email: String, password: String, mfa: Boolean, name: String?, verified: Boolean = true) {
        accounts[email] = Account(ApiUser("u-${accounts.size + 1}", email, name, "ru", "Europe/Moscow"), password, mfa, verified)
    }

    private suspend fun enter(call: String) {
        calls += call
        if (latencyMillis > 0) delay(latencyMillis)
        failNextWith?.let {
            failNextWith = null
            throw it
        }
    }

    private fun fail(code: ApiErrorCode, status: Int): Nothing = throw ApiException(code, status)

    private fun issue(user: ApiUser): AuthSession {
        counter += 1
        val refresh = "fake-refresh-$counter"
        liveRefreshTokens += refresh
        return AuthSession(user, MobileTokens("fake-access-$counter", refresh, 900))
    }

    override suspend fun signup(email: String, password: String) {
        enter("signup")
        if (accounts[email]?.verified == true) fail(ApiErrorCode.EMAIL_TAKEN, 409)
        if (password.length < AuthValidation.PASSWORD_MIN) fail(ApiErrorCode.PASSWORD_WEAK, 422)
        add(email, password, mfa = false, name = null, verified = false)
    }

    override suspend fun verifyEmail(email: String, code: String): AuthSession {
        enter("verifyEmail")
        val account = accounts[email] ?: fail(ApiErrorCode.INVALID_CODE, 422)
        if (code != EMAIL_CODE) fail(ApiErrorCode.INVALID_CODE, 422)
        account.verified = true
        return issue(account.user)
    }

    override suspend fun login(email: String, password: String): LoginOutcome {
        enter("login")
        val account = accounts[email]
        if (account == null || account.password != password) fail(ApiErrorCode.INVALID_CREDENTIALS, 401)
        if (!account.verified) fail(ApiErrorCode.EMAIL_NOT_VERIFIED, 403)
        return if (account.mfa) LoginOutcome.MfaRequired(ticketFor(email)) else LoginOutcome.Authenticated(issue(account.user))
    }

    override suspend fun mfaWithCode(ticket: String, code: String): AuthSession {
        enter("mfaWithCode")
        val account = accountOf(ticket)
        if (code != TOTP_CODE) fail(ApiErrorCode.INVALID_CODE, 401)
        return issue(account.user)
    }

    override suspend fun mfaWithBackupCode(ticket: String, backupCode: String): AuthSession {
        enter("mfaWithBackupCode")
        val account = accountOf(ticket)
        if (backupCode != BACKUP_CODE) fail(ApiErrorCode.INVALID_CODE, 401)
        return issue(account.user)
    }

    override suspend fun refresh(refreshToken: String): MobileTokens {
        enter("refresh")
        if (!liveRefreshTokens.remove(refreshToken)) fail(ApiErrorCode.TOKEN_INVALID, 401)
        counter += 1
        val next = "fake-refresh-$counter"
        liveRefreshTokens += next
        return MobileTokens("fake-access-$counter", next, 900)
    }

    /** Region of the last logout call (null when none was given): lets tests assert the revoke went to the session's region. */
    var lastLogoutRegion: String? = null
        private set

    override suspend fun logout(refreshToken: String, region: String?) {
        enter("logout")
        lastLogoutRegion = region
        liveRefreshTokens -= refreshToken
    }

    override suspend fun mfaSetup(): MfaSetup {
        enter("mfaSetup")
        return MfaSetup("otpauth://totp/Dozor:demo?secret=$TOTP_SECRET&issuer=Dozor", TOTP_SECRET)
    }

    override suspend fun mfaEnable(code: String): List<String> {
        enter("mfaEnable")
        if (code != TOTP_CODE) fail(ApiErrorCode.INVALID_CODE, 422)
        mfaEnabledForCurrentUser = true
        return List(8) { "demo-backup-%04d".format(it + 1) }
    }

    private fun ticketFor(email: String) = "fake-ticket:$email"

    private fun accountOf(ticket: String): Account {
        val email = ticket.removePrefix("fake-ticket:")
        return if (ticket.startsWith("fake-ticket:")) accounts[email] ?: fail(ApiErrorCode.TOKEN_INVALID, 401) else fail(ApiErrorCode.TOKEN_INVALID, 401)
    }

    companion object {
        const val DEMO_EMAIL = "anna@acme.test"
        const val MFA_EMAIL = "boris@acme.test"
        const val DEMO_PASSWORD = "correct horse battery"
        const val EMAIL_CODE = "123456"
        const val TOTP_CODE = "654321"
        const val BACKUP_CODE = "demo-backup-0001"
        const val TOTP_SECRET = "JBSWY3DPEHPK3PXP"
    }
}
