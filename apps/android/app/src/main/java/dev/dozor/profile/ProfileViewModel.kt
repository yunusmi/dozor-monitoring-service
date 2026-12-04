package dev.dozor.profile

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiUser
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class ProfileState(
    /** What the server last said (or the session knew at sign-in). */
    val me: ProfileMe,
    /** The form. It keeps what the person typed until a save succeeds. */
    val nameDraft: String,
    val localeDraft: String,
    val timezoneDraft: String,
    val loading: Boolean = false,
    val saving: Boolean = false,
    val nameIssue: ProfileValidation.Issue? = null,
    /** The last load or save failed. */
    val error: ApiErrorCode? = null,
    val saved: Boolean = false,
) {
    val change: ProfileChange get() = ProfileValidation.diff(me, nameDraft, localeDraft, timezoneDraft)
    val dirty: Boolean get() = !change.isEmpty

    companion object {
        fun of(me: ProfileMe) = ProfileState(me, me.name ?: "", me.locale, me.timezone)
    }
}

/** Profile tab: the account and its editable fields (Q-62: name, language, time zone). */
class ProfileViewModel(
    private val source: ProfileSource,
    private val sessionGeneration: StateFlow<Long>,
    private val viewer: ViewerProfile,
    private val user: ApiUser,
) : ViewModel() {

    private val _state = MutableStateFlow(ProfileState.of(viewer.me.value?.takeIf { it.id == user.id } ?: user.toProfile()))
    val state: StateFlow<ProfileState> = _state.asStateFlow()

    private var loadJob: Job? = null
    private var saveJob: Job? = null
    private var loadId = 0
    private var saveId = 0

    init {
        // Sign-out or another account: nothing typed for the old session stays.
        viewModelScope.launch {
            var seen = sessionGeneration.value
            sessionGeneration.collect { g ->
                if (g != seen) {
                    seen = g
                    loadId += 1
                    saveId += 1
                    loadJob?.cancel()
                    saveJob?.cancel()
                    _state.value = ProfileState.of(user.toProfile())
                }
            }
        }
    }

    fun setName(value: String) = _state.update { it.copy(nameDraft = value.take(ProfileValidation.NAME_MAX + 1), nameIssue = null, saved = false) }

    fun setLocale(value: String) = _state.update { it.copy(localeDraft = value, saved = false) }

    fun setTimezone(value: String) = _state.update { it.copy(timezoneDraft = value, saved = false) }

    /** Reads `GET /me` (it knows whether two-factor is on). The form is only replaced when nothing was edited. */
    fun load() {
        val id = ++loadId
        loadJob?.cancel()
        val generation = sessionGeneration.value
        _state.update { it.copy(loading = true, error = null) }
        loadJob = viewModelScope.launch {
            try {
                val me = source.me()
                if (id != loadId || generation != sessionGeneration.value) return@launch
                viewer.set(me)
                _state.update { if (it.dirty) it.copy(me = me, loading = false) else ProfileState.of(me).copy(saved = it.saved) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (id == loadId) _state.update { it.copy(loading = false, error = e.code) }
            }
        }
    }

    fun save() {
        val s = _state.value
        if (s.saving) return
        val issue = ProfileValidation.name(s.nameDraft)
        if (issue != null && s.nameDraft.trim() != (s.me.name ?: "")) {
            _state.update { it.copy(nameIssue = issue) }
            return
        }
        val change = s.change
        if (change.isEmpty) return
        if (change.locale != null && ProfileValidation.locale(change.locale) != null) return
        if (change.timezone != null && ProfileValidation.timezone(change.timezone) != null) return
        val id = ++saveId
        // An older GET still on the wire must not overwrite what this save brings back.
        loadId += 1
        loadJob?.cancel()
        val generation = sessionGeneration.value
        _state.update { it.copy(saving = true, loading = false, error = null, saved = false) }
        saveJob = viewModelScope.launch {
            try {
                val me = source.update(change)
                if (generation != sessionGeneration.value) return@launch
                viewer.set(me)
                _state.value = ProfileState.of(me).copy(saved = true)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                // The form keeps what was typed: the person can fix it or try again.
                if (id == saveId) _state.update { it.copy(saving = false, error = e.code) }
            }
        }
    }
}
