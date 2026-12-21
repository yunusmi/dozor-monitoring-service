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
    /** M5 Telegram row: a link is being asked for. */
    val telegramBusy: Boolean = false,
    /** The link to open now (one shot: the screen opens it and calls [ProfileViewModel.telegramHandled]); never kept longer. */
    val telegramOpen: TelegramLink? = null,
    val telegramError: ApiErrorCode? = null,
    /** The phone has nothing that opens a t.me link (no Telegram, no browser). */
    val telegramNoApp: Boolean = false,
) {
    val change: ProfileChange get() = ProfileValidation.diff(me, nameDraft, localeDraft, timezoneDraft)
    val dirty: Boolean get() = !change.isEmpty

    /** A reloaded or saved form keeps the Telegram row as it was (a link request may still be running). */
    fun withTelegramOf(other: ProfileState) = copy(
        telegramBusy = other.telegramBusy,
        telegramOpen = other.telegramOpen,
        telegramError = other.telegramError,
        telegramNoApp = other.telegramNoApp,
    )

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
    private var telegramJob: Job? = null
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
                    telegramJob?.cancel()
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
                _state.update { if (it.dirty) it.copy(me = me, loading = false) else ProfileState.of(me).copy(saved = it.saved).withTelegramOf(it) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (id == loadId) _state.update { it.copy(loading = false, error = e.code) }
            }
        }
    }

    /**
     * M5 "Telegram · Подключить": a fresh one-time link (`POST /me/telegram/link`), handed to the screen to open at once. Each press
     * asks for a new one (only the newest link works); the link is never logged or stored.
     */
    fun connectTelegram() {
        if (_state.value.telegramBusy) return
        val generation = sessionGeneration.value
        _state.update { it.copy(telegramBusy = true, telegramError = null, telegramNoApp = false, telegramOpen = null) }
        telegramJob = viewModelScope.launch {
            try {
                val link = source.telegramLink()
                if (generation != sessionGeneration.value) return@launch
                _state.update { it.copy(telegramBusy = false, telegramOpen = link) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (generation == sessionGeneration.value) _state.update { it.copy(telegramBusy = false, telegramError = e.code) }
            }
        }
    }

    /** The screen opened the link ([opened]) or found nothing to open it with; either way the link is dropped. */
    fun telegramHandled(opened: Boolean) = _state.update { it.copy(telegramOpen = null, telegramNoApp = !opened) }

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
                _state.update { ProfileState.of(me).copy(saved = true).withTelegramOf(it) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                // The form keeps what was typed: the person can fix it or try again.
                if (id == saveId) _state.update { it.copy(saving = false, error = e.code) }
            }
        }
    }
}
