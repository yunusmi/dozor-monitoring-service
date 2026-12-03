package dev.dozor.auth

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

sealed interface MfaSetupStep {
    data object Intro : MfaSetupStep

    /** The TOTP secret is on screen: the window must be FLAG_SECURE. */
    class Secret(val setup: MfaSetup) : MfaSetupStep {
        override fun toString(): String = "Secret"
    }

    /** The backup codes, shown once: FLAG_SECURE too. */
    class BackupCodes(val codes: List<String>) : MfaSetupStep {
        override fun toString(): String = "BackupCodes"
    }
}

data class MfaSetupUiState(
    val step: MfaSetupStep = MfaSetupStep.Intro,
    val busy: Boolean = false,
    val issue: AuthValidation.Issue? = null,
    val error: ApiErrorCode? = null,
) {
    /** True on every step that shows a secret. */
    val showsSecret: Boolean get() = step !is MfaSetupStep.Intro
}

/** Turning on TOTP from the profile: secret, confirmation code, backup codes. Nothing here is logged or persisted. */
class MfaSetupViewModel(private val source: AuthSource) : ViewModel() {
    private val _state = MutableStateFlow(MfaSetupUiState())
    val state: StateFlow<MfaSetupUiState> = _state.asStateFlow()

    /** Forget the secret and the codes (the screen was closed). */
    fun wipe() {
        _state.value = MfaSetupUiState()
    }

    fun start() {
        launchAction {
            val setup = source.mfaSetup()
            _state.update { it.copy(step = MfaSetupStep.Secret(setup)) }
        }
    }

    fun confirm(code: String) {
        AuthValidation.sixDigitCode(code)?.let { issue ->
            _state.update { it.copy(issue = issue, error = null) }
            return
        }
        launchAction {
            val codes = source.mfaEnable(AuthValidation.normalizeSixDigits(code))
            _state.update { it.copy(step = MfaSetupStep.BackupCodes(codes)) }
        }
    }

    private fun launchAction(block: suspend () -> Unit) {
        if (_state.value.busy) return
        _state.update { it.copy(busy = true, issue = null, error = null) }
        viewModelScope.launch {
            try {
                block()
                _state.update { it.copy(busy = false) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                _state.update { it.copy(busy = false, error = e.code) }
            } catch (e: Exception) {
                _state.update { it.copy(busy = false, error = ApiErrorCode.UNKNOWN) }
            }
        }
    }
}
