package dev.dozor.auth

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.Region
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

sealed interface AuthStep {
    data object SignIn : AuthStep
    data object SignUp : AuthStep

    /** The 6-digit code of the confirmation email. */
    class VerifyEmail(val email: String) : AuthStep

    /** The second factor; [ticket] proves the password step and is secret. */
    class Mfa(val ticket: String) : AuthStep {
        override fun toString(): String = "Mfa"
    }

    /** A checked QR code: the person confirms the server before anything is sent. The code is secret. */
    class PairConfirm(val pairing: ScannedPairing) : AuthStep {
        override fun toString(): String = "PairConfirm"
    }
}

enum class Field { EMAIL, PASSWORD, CODE }

/** What the screens render. Holds no password and no code: those live in the text fields and go straight to the source. */
data class AuthUiState(
    val step: AuthStep = AuthStep.SignIn,
    val busy: Boolean = false,
    val issues: Map<Field, AuthValidation.Issue> = emptyMap(),
    /** The server (or the network) refused the last action. */
    val error: ApiErrorCode? = null,
    /** Tries left that the server reported with the last wrong second factor; null when it said nothing usable. */
    val attemptsLeft: Int? = null,
    /** Why the last QR sign-in stopped (T-403); cleared by the next action. */
    val pairingIssue: PairingIssue? = null,
)

/** The signed-out flow: sign in, sign up, email code, second factor, QR. On success the session goes to [SessionManager]. */
class AuthViewModel(
    private val source: AuthSource,
    private val session: SessionManager,
    /** The build talks only to the local backend (debug): decides which `server` of a QR payload is ours ([PairingPayload]). */
    private val localBackend: Boolean = dev.dozor.BuildConfig.LOCAL_BACKEND,
    /** Wall clock for the life of a scanned code. */
    private val clock: () -> Long = System::currentTimeMillis,
    private val server: dev.dozor.core.api.ApiConfig = dev.dozor.core.api.ApiConfig.forRegion(Region.RU),
    private val scope: dev.dozor.ServerScope = dev.dozor.ServerScope(),
    /** Wire name of the region picked on the sign-in screen; stored with the session. Last, so callers can pass it as a trailing lambda. */
    private val region: () -> String? = { null },
) : ViewModel() {

    private val _state = MutableStateFlow(AuthUiState())
    val state: StateFlow<AuthUiState> = _state.asStateFlow()

    fun goTo(step: AuthStep) {
        if (_state.value.busy) return
        _state.value = AuthUiState(step = step)
    }

    /** System Back inside the flow: true when it was consumed. */
    fun back(): Boolean = when (_state.value.step) {
        AuthStep.SignIn -> false
        else -> {
            goTo(AuthStep.SignIn)
            true
        }
    }

    fun signIn(email: String, password: String) {
        val issues = issuesOf(Field.EMAIL to AuthValidation.email(email), Field.PASSWORD to AuthValidation.loginPassword(password))
        if (issues.isNotEmpty()) return reject(issues)
        launchAction {
            when (val outcome = source.login(AuthValidation.normalizeEmail(email), password)) {
                is LoginOutcome.Authenticated -> finish(outcome.session)
                is LoginOutcome.MfaRequired -> _state.value = AuthUiState(step = AuthStep.Mfa(outcome.ticket))
            }
        }
    }

    fun signUp(email: String, password: String) {
        val issues = issuesOf(
            Field.EMAIL to AuthValidation.email(email),
            Field.PASSWORD to AuthValidation.newPassword(password, email),
        )
        if (issues.isNotEmpty()) return reject(issues)
        val normalized = AuthValidation.normalizeEmail(email)
        launchAction {
            source.signup(normalized, password)
            _state.value = AuthUiState(step = AuthStep.VerifyEmail(normalized))
        }
    }

    fun verifyEmail(code: String) {
        val step = _state.value.step as? AuthStep.VerifyEmail ?: return
        AuthValidation.sixDigitCode(code)?.let { return reject(mapOf(Field.CODE to it)) }
        launchAction { finish(source.verifyEmail(step.email, AuthValidation.normalizeSixDigits(code))) }
    }

    fun submitTotp(code: String) {
        val step = _state.value.step as? AuthStep.Mfa ?: return
        AuthValidation.sixDigitCode(code)?.let { return reject(mapOf(Field.CODE to it)) }
        launchAction { finish(source.mfaWithCode(step.ticket, AuthValidation.normalizeSixDigits(code))) }
    }

    fun submitBackupCode(code: String) {
        val step = _state.value.step as? AuthStep.Mfa ?: return
        AuthValidation.backupCode(code)?.let { return reject(mapOf(Field.CODE to it)) }
        launchAction { finish(source.mfaWithBackupCode(step.ticket, AuthValidation.normalizeBackupCode(code))) }
    }

    /** The code scanner returned [raw] (untrusted). Taken only on the sign-in screen and when nothing runs; nothing is sent here. */
    fun onScanned(raw: String?) {
        val current = _state.value
        if (!scope.active || current.busy || current.step != AuthStep.SignIn) return
        _state.value = current.scanned(PairingPayload.parse(raw, localBackend, server), clock())
    }

    /** The scanner could not start (no Google Play services, the module failed to load). */
    fun onScannerUnavailable() {
        val current = _state.value
        if (!scope.active || current.busy || current.step != AuthStep.SignIn) return
        _state.value = current.copy(issues = emptyMap(), error = null, attemptsLeft = null, pairingIssue = PairingIssue.ScannerUnavailable)
    }

    /** The confirmation screen's timer: drops a code whose local life is over. */
    fun checkPairingLife() {
        _state.update { it.pairingDue(clock()) }
    }

    /**
     * The person confirmed the server. An expired code is dropped without a request. [selectRegion] is called with the region of a
     * [PairingTarget.RegionServer] right before the request, so the request and the stored session go to the server the QR named.
     */
    fun confirmPairing(selectRegion: (Region) -> Unit) {
        val current = _state.value
        val step = current.step as? AuthStep.PairConfirm ?: return
        if (!scope.active || current.busy) return
        val due = current.pairingDue(clock())
        if (due !== current) {
            _state.value = due
            return
        }
        (step.pairing.target as? PairingTarget.RegionServer)?.let { selectRegion(it.region) }
        launchAction(onRefused = { pairingFailedWith(it) }) { finish(source.pair(step.pairing.code)) }
    }

    /** Hands the session over and resets the flow, so the next sign-out starts from a clean sign-in screen. */
    private suspend fun finish(authenticated: AuthSession) {
        session.adopt(authenticated, region())
        _state.value = AuthUiState(busy = true) // the action wrapper clears busy right after
    }

    private fun issuesOf(vararg pairs: Pair<Field, AuthValidation.Issue?>): Map<Field, AuthValidation.Issue> =
        pairs.mapNotNull { (f, i) -> i?.let { f to it } }.toMap()

    private fun reject(issues: Map<Field, AuthValidation.Issue>) {
        _state.update { it.rejected(issues) }
    }

    private fun launchAction(
        onRefused: AuthUiState.(ApiException) -> AuthUiState = { failedWith(it) },
        block: suspend () -> Unit,
    ) {
        if (_state.value.busy || !scope.startAuth()) return
        _state.update { it.started() }
        viewModelScope.launch {
            try {
                block()
                _state.update { it.copy(busy = false) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                _state.update { it.onRefused(e) }
            } catch (e: Exception) {
                _state.update { it.copy(busy = false, error = ApiErrorCode.UNKNOWN, attemptsLeft = null) }
            }
        }.invokeOnCompletion { scope.finishAuth() }
    }
}

// State steps of the flow, pure so they are unit-tested without a main dispatcher.

/** Local validation refused the input: no server error and no counter from an earlier try stay on screen. */
internal fun AuthUiState.rejected(issues: Map<Field, AuthValidation.Issue>): AuthUiState =
    copy(issues = issues, error = null, attemptsLeft = null, pairingIssue = null)

/** A request starts: the last answer (error and tries left) is cleared, so a stale counter is never shown. */
internal fun AuthUiState.started(): AuthUiState =
    copy(busy = true, issues = emptyMap(), error = null, attemptsLeft = null, pairingIssue = null)

/** A scan result: a checked code waits for confirmation with its local life; anything else stays on sign-in with the reason. */
internal fun AuthUiState.scanned(scan: PairingScan, now: Long): AuthUiState = when (scan) {
    is PairingScan.Ready -> AuthUiState(step = AuthStep.PairConfirm(ScannedPairing(scan.code, scan.target, PairingLife.deadline(null, now))))
    is PairingScan.ForeignServer -> AuthUiState(pairingIssue = PairingIssue.ForeignServer(scan.host))
    PairingScan.NotDozor -> AuthUiState(pairingIssue = PairingIssue.NotDozor)
}

/** A code whose life is over (exactly at the deadline too) is dropped; a request already on its way is left alone. Same instance otherwise. */
internal fun AuthUiState.pairingDue(now: Long): AuthUiState {
    val step = step as? AuthStep.PairConfirm ?: return this
    if (busy || now < step.pairing.deadline) return this
    return AuthUiState(pairingIssue = PairingIssue.Expired)
}

/**
 * The server refused the code (used, expired, unknown, malformed): it is dropped and the person is sent back for a new one. Anything
 * else (no connection, rate limit, server error) keeps the confirmation, so the same code can be tried again within its life.
 */
internal fun AuthUiState.pairingFailedWith(e: ApiException): AuthUiState = when (e.code) {
    ApiErrorCode.TOKEN_INVALID, ApiErrorCode.TOKEN_EXPIRED, ApiErrorCode.VALIDATION_FAILED, ApiErrorCode.UNAUTHENTICATED ->
        AuthUiState(pairingIssue = PairingIssue.Rejected)
    else -> failedWith(e)
}

/** The server refused. Tries left are kept only with `invalid_code` (the mapper sets them there only; checked again here). */
internal fun AuthUiState.failedWith(e: ApiException): AuthUiState =
    copy(busy = false, error = e.code, attemptsLeft = if (e.code == ApiErrorCode.INVALID_CODE) e.attemptsLeft else null)
