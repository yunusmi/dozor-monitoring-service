package dev.dozor.profile

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.util.UUID

/** Why a switch did not move. */
enum class RulesHint {
    /** Quiet hours never apply to Critical: with no other rule there is nothing to make quiet. */
    QUIET_NEEDS_A_RULE,

    /** "Only on my shift" is a flag of the rules: with no rule there is nothing to carry it. */
    SHIFT_NEEDS_A_RULE,

    /** Ten rules already (contract bound): no room for another severity. */
    RULE_LIMIT,
}

data class RulesState(
    /** What the switches show: the server's document, or the one being saved (the switch moves at once). */
    val doc: NotificationRules? = null,
    /** The last document the server confirmed; a failed save goes back to it. */
    val confirmed: NotificationRules? = null,
    val loading: Boolean = false,
    /** The switch whose save is on the wire; every switch waits until it is answered (one save at a time). */
    val saving: NotificationSwitch? = null,
    val error: ApiErrorCode? = null,
    val hint: RulesHint? = null,
    /** Rules switched off on this screen, by severity, so switching on again gives their steps back. */
    val removed: Map<String, UserRule> = emptyMap(),
) {
    val switches: SwitchStates? get() = doc?.let(NotificationSwitchMapping::states)
}

/** The pure state changes of the M5 switches (the view model only runs the calls). */
object RulesEditor {
    fun loading(state: RulesState): RulesState = state.copy(loading = true, error = null)

    fun loaded(state: RulesState, doc: NotificationRules): RulesState =
        state.copy(doc = doc, confirmed = doc, loading = false, error = null, saving = null)

    fun loadFailed(state: RulesState, code: ApiErrorCode): RulesState = state.copy(loading = false, error = code)

    /** The next state and the body to PUT; a null body: nothing is sent (not loaded, a save running, or nothing changes). */
    fun toggle(state: RulesState, switch: NotificationSwitch, on: Boolean, timezone: String): Pair<RulesState, NotificationRules?> {
        val doc = state.doc ?: return state to null
        if (state.saving != null || state.loading) return state to null
        val severity = when (switch) {
            NotificationSwitch.CRITICAL -> NotificationSwitchMapping.CRITICAL
            NotificationSwitch.WARNING -> NotificationSwitchMapping.WARNING
            else -> null
        }
        val next = NotificationSwitchMapping.apply(doc, switch, on, timezone, severity?.let { state.removed[it] })
        if (next == doc) {
            val hint = when {
                switch == NotificationSwitch.QUIET_HOURS && doc.rules.none { it.severity != NotificationSwitchMapping.CRITICAL } ->
                    RulesHint.QUIET_NEEDS_A_RULE
                switch == NotificationSwitch.ONLY_ON_SHIFT && doc.rules.isEmpty() -> RulesHint.SHIFT_NEEDS_A_RULE
                severity != null && on && doc.rules.none { it.severity == severity } -> RulesHint.RULE_LIMIT
                else -> null
            }
            return state.copy(hint = hint) to null
        }
        val removed = if (severity != null && !on) {
            val old = doc.rules.firstOrNull { it.severity == severity }
            if (old != null) state.removed + (severity to old) else state.removed
        } else {
            state.removed
        }
        // The recovery key goes out only with its own switch: an absent key keeps the stored choice (T-392), so a rules change made
        // here never overwrites a recovery choice made elsewhere meanwhile.
        val body = if (switch == NotificationSwitch.RECOVERY) next else next.copy(recovery = null)
        return state.copy(doc = next, saving = switch, error = null, hint = null, removed = removed) to body
    }

    /** The server's answer is what the switches show from now on. A server that never knew recovery keeps it hidden. */
    fun saved(state: RulesState, answer: NotificationRules): RulesState =
        state.copy(doc = answer, confirmed = answer, saving = null, error = null)

    /** The switch goes back; the person sees why. */
    fun saveFailed(state: RulesState, code: ApiErrorCode): RulesState =
        state.copy(doc = state.confirmed, saving = null, error = code)
}

/**
 * M5 switches of the current company. Keyed by user and company in the shell, and reset when the scope generation moves (sign-out,
 * another account, another company): personal rules belong to one company, nothing of another stays on screen.
 */
class NotificationRulesViewModel(
    private val source: ProfileSource,
    private val scopeGeneration: StateFlow<Long>,
    /** The profile time zone (quiet hours are written in it). */
    private val timezone: () -> String,
    private val onScopeMissing: () -> Unit = {},
    private val newKey: () -> String = { UUID.randomUUID().toString() },
) : ViewModel() {

    private val _state = MutableStateFlow(RulesState())
    val state: StateFlow<RulesState> = _state.asStateFlow()

    private var loadJob: Job? = null
    private var saveJob: Job? = null
    private var epoch = 0

    init {
        viewModelScope.launch {
            var seen = scopeGeneration.value
            scopeGeneration.collect { g ->
                if (g != seen) {
                    seen = g
                    epoch += 1
                    loadJob?.cancel()
                    saveJob?.cancel()
                    _state.value = RulesState()
                }
            }
        }
    }

    fun load() {
        if (_state.value.saving != null) return
        val mine = ++epoch
        loadJob?.cancel()
        val generation = scopeGeneration.value
        _state.update(RulesEditor::loading)
        loadJob = viewModelScope.launch {
            try {
                val doc = source.notificationRules()
                if (mine != epoch || generation != scopeGeneration.value) return@launch
                _state.update { RulesEditor.loaded(it, doc) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (mine == epoch) _state.update { RulesEditor.loadFailed(it, e.code) }
                if (e.code == ApiErrorCode.NOT_FOUND) onScopeMissing()
            }
        }
    }

    fun set(switch: NotificationSwitch, on: Boolean) {
        val (next, body) = RulesEditor.toggle(_state.value, switch, on, timezone())
        _state.value = next
        if (body == null) return
        val mine = ++epoch
        val generation = scopeGeneration.value
        val key = newKey()
        saveJob = viewModelScope.launch {
            try {
                val answer = source.putNotificationRules(body, key)
                if (mine != epoch || generation != scopeGeneration.value) return@launch
                _state.update { RulesEditor.saved(it, answer) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (mine == epoch && generation == scopeGeneration.value) _state.update { RulesEditor.saveFailed(it, e.code) }
                if (e.code == ApiErrorCode.NOT_FOUND) onScopeMissing()
            }
        }
    }
}
