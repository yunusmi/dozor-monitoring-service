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

    /** Ten rules already (contract bound): no room for the push-only rule of a severity that has none. */
    RULE_LIMIT,
}

/** What the screen says about the last thing that happened. */
enum class RulesNotice {
    /** A save got no definite answer (no connection, timeout, 5xx, an unreadable answer): it may have been applied, so the rules were read again. */
    MAYBE_SAVED,
}

data class RulesState(
    /** What the switches show: the server's document, or the one being saved (the switch moves at once). */
    val doc: NotificationRules? = null,
    /** The last document the server confirmed; a refused save goes back to it. */
    val confirmed: NotificationRules? = null,
    /** The company the document was read from; every PUT goes there and nowhere else. */
    val companyId: String? = null,
    /** The scope generation the document was read in; a switch after it moved sends nothing. */
    val generation: Long? = null,
    val loading: Boolean = false,
    /** The switch whose save is on the wire; every switch waits until it is answered (one save at a time). */
    val saving: NotificationSwitch? = null,
    /** The last load failed, or the last save was refused (then the switch is back where it was). */
    val error: ApiErrorCode? = null,
    /** [error] belongs to a save (true) or to a load (false). */
    val errorOfSave: Boolean = false,
    val notice: RulesNotice? = null,
    val hint: RulesHint? = null,
    /**
     * Severities "off" made push-only on this screen (Q-133), with what they were before, so they show off and switching on gives the
     * old steps back. Only marks that still match [doc] are kept ([NotificationSwitchMapping.stillOff]).
     */
    val switchedOff: Map<String, BeforeOff> = emptyMap(),
    /** The marks that belong to [confirmed]; a refused save goes back to them. */
    val switchedOffConfirmed: Map<String, BeforeOff> = emptyMap(),
) {
    val switches: SwitchStates? get() = doc?.let { NotificationSwitchMapping.states(it, switchedOff.keys) }
}

/** What the view model sends for a switch: the company and generation of the document, and the body. */
data class RulesPut(val companyId: String, val generation: Long, val body: NotificationRules)

/** The pure state changes of the M5 switches (the view model only runs the calls). */
object RulesEditor {
    fun loading(state: RulesState): RulesState = state.copy(loading = true, error = null, errorOfSave = false)

    fun loaded(state: RulesState, doc: NotificationRules, companyId: String, generation: Long): RulesState {
        val off = NotificationSwitchMapping.stillOff(state.switchedOff, doc)
        return state.copy(
            doc = doc, confirmed = doc, companyId = companyId, generation = generation, loading = false, error = null, saving = null,
            switchedOff = off, switchedOffConfirmed = off,
        )
    }

    /** Nothing readable: the switches stay hidden until a load works (a stale document is never a base for a switch). */
    fun loadFailed(state: RulesState, code: ApiErrorCode): RulesState =
        state.copy(loading = false, error = code, errorOfSave = false)

    /**
     * The next state and what to PUT; null: nothing is sent (not loaded, a load or save running, nothing changes, or the document is
     * of an older scope: another company or session since it was read, [generation] is the current one).
     */
    fun toggle(state: RulesState, switch: NotificationSwitch, on: Boolean, timezone: String, generation: Long): Pair<RulesState, RulesPut?> {
        val doc = state.doc ?: return state to null
        val company = state.companyId ?: return state to null
        if (state.saving != null || state.loading) return state to null
        if (state.generation != generation) return state to null
        val severity = when (switch) {
            NotificationSwitch.CRITICAL -> NotificationSwitchMapping.CRITICAL
            NotificationSwitch.WARNING -> NotificationSwitchMapping.WARNING
            else -> null
        }
        val next = NotificationSwitchMapping.apply(doc, switch, on, timezone, severity?.let { state.switchedOff[it] })
        val switchedOff = when {
            severity == null -> state.switchedOff
            on -> state.switchedOff - severity
            // Off: remember the rule as read (or that there was none) the first time; a push-only rule read as it is is marked too
            // (nothing to send), and its "before" is itself, so "on" again changes nothing (the default for "on" is push at once).
            NotificationSwitchMapping.isPushOnly(next, severity) ->
                state.switchedOff + (severity to (state.switchedOff[severity] ?: BeforeOff(doc.rules.firstOrNull { it.severity == severity })))
            else -> state.switchedOff
        }
        if (next == doc) {
            val hint = when {
                switch == NotificationSwitch.QUIET_HOURS && doc.rules.none { it.severity != NotificationSwitchMapping.CRITICAL } ->
                    RulesHint.QUIET_NEEDS_A_RULE
                switch == NotificationSwitch.ONLY_ON_SHIFT && doc.rules.isEmpty() -> RulesHint.SHIFT_NEEDS_A_RULE
                severity != null && !on && doc.rules.none { it.severity == severity } -> RulesHint.RULE_LIMIT
                else -> null
            }
            // Nothing to send; only the switch moves when the rule already is what that position writes. No save runs here, so the
            // document on screen is the confirmed one and the marks are confirmed with it.
            return state.copy(hint = hint, switchedOff = switchedOff, switchedOffConfirmed = switchedOff) to null
        }
        // The recovery key goes out only with its own switch: an absent key keeps the stored choice (T-392), so a rules change made
        // here never overwrites a recovery choice made elsewhere meanwhile.
        val body = if (switch == NotificationSwitch.RECOVERY) next else next.copy(recovery = null)
        val sending = state.copy(doc = next, saving = switch, error = null, errorOfSave = false, notice = null, hint = null, switchedOff = switchedOff)
        return sending to RulesPut(company, generation, body)
    }

    /** The server's answer is what the switches show from now on. A server that never knew recovery keeps it hidden. */
    fun saved(state: RulesState, answer: NotificationRules): RulesState {
        val off = NotificationSwitchMapping.stillOff(state.switchedOff, answer)
        return state.copy(doc = answer, confirmed = answer, saving = null, error = null, errorOfSave = false, switchedOff = off, switchedOffConfirmed = off)
    }

    /**
     * A definite refusal: the server answered 4xx, so nothing was applied. 408 (the server gave up waiting, the request may still be
     * running) and `idempotency_in_progress` (the first try of this key is still running) are not definite.
     */
    fun isRefusal(e: ApiException): Boolean =
        e.httpStatus in 400..499 && e.httpStatus != 408 && e.code != ApiErrorCode.IDEMPOTENCY_IN_PROGRESS

    /** Refused: the switch goes back; the person sees why. */
    fun saveRefused(state: RulesState, code: ApiErrorCode): RulesState =
        state.copy(doc = state.confirmed, saving = null, error = code, errorOfSave = true, switchedOff = state.switchedOffConfirmed)

    /**
     * No definite answer: the change may or may not be stored. Neither the old nor the new document is trusted; the switches hide
     * and the rules are read again ([loading]), so the next switch is built on what the server really has. The marks of both are kept
     * until the re-read ([loaded] keeps only those that still match): an "off" that was stored stays off, and so does an "on" that was
     * not.
     */
    fun saveUnknown(state: RulesState): RulesState {
        val marks = state.switchedOffConfirmed + state.switchedOff
        return state.copy(
            doc = null, confirmed = null, saving = null, loading = true, error = null, errorOfSave = false, notice = RulesNotice.MAYBE_SAVED,
            switchedOff = marks, switchedOffConfirmed = marks,
        )
    }
}

/**
 * M5 switches of [companyId]. Keyed by user and company in the shell, and reset when the scope generation moves (sign-out, another
 * account, another company): personal rules belong to one company, nothing of another stays on screen, and every call names
 * [companyId] itself (never "the current company", which a switch changes before this view model is reset).
 */
class NotificationRulesViewModel(
    private val source: ProfileSource,
    private val companyId: String,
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
        _state.update(RulesEditor::loading)
        read()
    }

    private fun read() {
        val mine = ++epoch
        loadJob?.cancel()
        val generation = scopeGeneration.value
        loadJob = viewModelScope.launch {
            try {
                val doc = source.notificationRules(companyId)
                if (mine != epoch || generation != scopeGeneration.value) return@launch
                _state.update { RulesEditor.loaded(it, doc, companyId, generation) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (mine == epoch) _state.update { RulesEditor.loadFailed(it, e.code) }
                if (e.code == ApiErrorCode.NOT_FOUND) onScopeMissing()
            }
        }
    }

    fun set(switch: NotificationSwitch, on: Boolean) {
        val (next, put) = RulesEditor.toggle(_state.value, switch, on, timezone(), scopeGeneration.value)
        _state.value = next
        if (put == null) return
        val mine = ++epoch
        val key = newKey()
        saveJob = viewModelScope.launch {
            try {
                val answer = source.putNotificationRules(put.companyId, put.body, key)
                if (mine != epoch || put.generation != scopeGeneration.value) return@launch
                _state.update { RulesEditor.saved(it, answer) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (mine != epoch || put.generation != scopeGeneration.value) return@launch
                if (RulesEditor.isRefusal(e)) {
                    _state.update { RulesEditor.saveRefused(it, e.code) }
                    if (e.code == ApiErrorCode.NOT_FOUND) onScopeMissing()
                } else {
                    _state.update(RulesEditor::saveUnknown)
                    read()
                }
            }
        }
    }
}
