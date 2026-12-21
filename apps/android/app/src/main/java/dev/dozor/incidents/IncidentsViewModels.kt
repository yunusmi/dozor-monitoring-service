package dev.dozor.incidents

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.widgets.IncidentWidgetData
import dev.dozor.widgets.WidgetSink
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class IncidentsListState(
    val filter: IncidentFilter = IncidentFilter.OPEN,
    val items: List<Incident> = emptyList(),
    val nextCursor: String? = null,
    val loading: Boolean = true,
    val loadingMore: Boolean = false,
    /** The last load failed. With items on screen this is only a small notice; without, the full error. */
    val error: ApiErrorCode? = null,
    /** Display names by user id of the company (who took an incident). */
    val names: Map<String, String> = emptyMap(),
)

/** D3: the list of incidents behind the three chips. */
class IncidentsListViewModel(
    private val repo: IncidentsRepository,
    private val userId: String,
    private val sink: WidgetSink = WidgetSink.None,
    private val clock: () -> Long = System::currentTimeMillis,
    /** Moves when the session or the company changes (T-394): what is shown belongs to the old one and is dropped. */
    private val scopeGeneration: StateFlow<Long> = repo.sessionGeneration,
    /** Names of the people of the company ("Ведёт Аня К."); decoration, never fails the list. */
    private val names: suspend () -> Map<String, String> = { emptyMap() },
    /** A list call answered "not found": the company itself may be gone for this person (T-394), the shell re-reads the companies. */
    private val onScopeMissing: () -> Unit = {},
) : ViewModel() {

    private val _state = MutableStateFlow(IncidentsListState())
    val state: StateFlow<IncidentsListState> = _state.asStateFlow()

    private var requestId = 0
    private var job: Job? = null
    private var pages = 0

    init {
        // Sign-out or another account: what this view model shows belongs to the old session, drop it at once.
        viewModelScope.launch {
            var seen = scopeGeneration.value
            scopeGeneration.collect { g ->
                if (g != seen) {
                    seen = g
                    requestId += 1
                    job?.cancel()
                    pages = 0
                    _state.value = IncidentsListState()
                }
            }
        }
    }

    fun setFilter(filter: IncidentFilter) {
        if (filter == _state.value.filter) return
        _state.value = IncidentsListState(filter = filter)
        pages = 0
        refresh()
    }

    /** [silent]: the periodic refresh; it keeps what is on screen while loading and never shows the spinner. */
    fun refresh(silent: Boolean = false) {
        if (silent && pages > 1) return // do not throw away pages the user scrolled to
        val id = ++requestId
        job?.cancel()
        val filter = _state.value.filter
        if (!silent) _state.update { it.copy(loading = true, loadingMore = false, error = null) }
        job = viewModelScope.launch {
            try {
                val generation = scopeGeneration.value
                val page = repo.list(filter, userId, null)
                val people = peopleOf(page.items)
                if (id != requestId) return@launch
                // The open list is the source of the home-screen widgets (D6); only while this session is still the one that asked.
                if (filter == IncidentFilter.OPEN && generation == scopeGeneration.value) publishWidgets(page.items)
                pages = 1
                _state.update { it.copy(items = page.items, nextCursor = page.nextCursor, loading = false, error = null, names = people ?: it.names) }
                repo.connectionRestored()
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (id == requestId) _state.update { it.copy(loading = false, error = e.code) }
                if (e.code == ApiErrorCode.NOT_FOUND) onScopeMissing()
            }
        }
    }

    /** Re-reads the open incidents for the home-screen widgets only (after an action on the detail screen); the list on screen is untouched. */
    fun refreshWidgets() {
        viewModelScope.launch {
            try {
                val generation = scopeGeneration.value
                val page = repo.list(IncidentFilter.OPEN, userId, null)
                if (generation == scopeGeneration.value) publishWidgets(page.items)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                // the widgets keep what they have
            }
        }
    }

    /** Names only when someone else took an incident (the only place the list names a person); null: nothing to ask. */
    private suspend fun peopleOf(items: List<Incident>): Map<String, String>? {
        if (items.none { it.ackedBy != null && it.ackedBy != userId }) return null
        return try {
            names()
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            null
        }
    }

    private fun publishWidgets(open: List<Incident>) {
        val untaken = open.filter { it.status == IncidentStatus.TRIGGERED }
        // The line shows the worst untaken incident (critical first, then the newest), else the newest open one.
        val top = untaken.firstOrNull { it.severity == Severity.CRITICAL } ?: untaken.firstOrNull() ?: open.firstOrNull()
        sink.publishIncident(
            userId,
            if (top == null) null else IncidentWidgetData(
                number = top.number,
                title = top.title,
                critical = top.severity == Severity.CRITICAL,
                startedAtMillis = top.startedAtMillis,
                openCount = open.size,
                untakenCount = untaken.size,
                updatedAtMillis = clock(),
            ),
        )
    }

    fun loadMore() {
        val s = _state.value
        val cursor = s.nextCursor ?: return
        if (s.loading || s.loadingMore) return
        val id = requestId
        _state.update { it.copy(loadingMore = true) }
        viewModelScope.launch {
            try {
                val page = repo.list(s.filter, userId, cursor)
                val people = peopleOf(page.items)
                if (id != requestId) return@launch
                pages += 1
                _state.update {
                    it.copy(items = it.items + page.items, nextCursor = page.nextCursor, loadingMore = false, error = null, names = people ?: it.names)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (id == requestId) _state.update { it.copy(loadingMore = false, error = e.code) }
            }
        }
    }
}

/** What the screen says after an action. */
sealed interface ActionNotice {
    val kind: IncidentAction

    class Sent(override val kind: IncidentAction) : ActionNotice
    class Queued(override val kind: IncidentAction) : ActionNotice
    class Rejected(override val kind: IncidentAction, val code: ApiErrorCode) : ActionNotice
    class NotSaved(override val kind: IncidentAction) : ActionNotice
}

data class IncidentDetailState(
    val detail: IncidentDetail? = null,
    val loading: Boolean = true,
    val error: ApiErrorCode? = null,
    /** An action is on its way (buttons are disabled). */
    val busy: Boolean = false,
    val notice: ActionNotice? = null,
    /** The note being written. Lives here, not in the sheet: it is cleared only when the note was sent or queued, never on a failure. */
    val noteDraft: String = "",
)

/** D4: one incident with its timeline and the actions of the bottom sheet. */
class IncidentDetailViewModel(
    private val repo: IncidentsRepository,
    private val incidentId: String,
    /** Called after an action that reached the server or the queue, so the widgets follow (the take tile counts untaken incidents). */
    private val onActed: () -> Unit = {},
    /** Moves when the session or the company changes (T-394). */
    private val scopeGeneration: StateFlow<Long> = repo.sessionGeneration,
) : ViewModel() {

    private val _state = MutableStateFlow(IncidentDetailState())
    val state: StateFlow<IncidentDetailState> = _state.asStateFlow()

    /** Actions of this incident that wait for a connection. */
    val queued get() = repo.queued

    private var job: Job? = null

    /** The session changed under this instance (sign-out): its state was wiped, so the next time the screen opens it must load again. */
    @Volatile
    private var stale = false

    init {
        load(silent = false)
        viewModelScope.launch {
            var seen = scopeGeneration.value
            scopeGeneration.collect { g ->
                if (g != seen) {
                    seen = g
                    job?.cancel()
                    stale = true
                    _state.value = IncidentDetailState(loading = false) // nothing of the old session stays, the screen is going away
                }
            }
        }
    }

    /** Called when the screen opens: a view model that was wiped by a sign-out and is reopened after signing in again loads afresh. */
    fun ensureLoaded() {
        if (stale) {
            stale = false
            load(silent = false)
        }
    }

    fun setNoteDraft(text: String) {
        _state.update { it.copy(noteDraft = text.take(4000)) }
    }

    fun load(silent: Boolean) {
        job?.cancel()
        if (!silent) _state.update { it.copy(loading = true, error = null) }
        job = viewModelScope.launch {
            try {
                val detail = repo.get(incidentId)
                _state.update { it.copy(detail = detail, loading = false, error = null) }
                repo.connectionRestored()
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                _state.update { it.copy(loading = false, error = e.code) }
            }
        }
    }

    fun act(kind: IncidentAction, minutes: Int? = null, text: String? = null) {
        if (_state.value.busy) return
        // The level the screen shows: a second tap, or a retry after a lost answer, then cannot page one level more.
        val expectLevel: Int? = if (kind == IncidentAction.ESCALATE) _state.value.detail?.incident?.escalationLevel else null
        _state.update { it.copy(busy = true, notice = null) }
        viewModelScope.launch {
            val notice: ActionNotice = when (val outcome = repo.perform(kind, incidentId, minutes, text, expectLevel)) {
                ActionOutcome.Sent -> ActionNotice.Sent(kind)
                ActionOutcome.Queued -> ActionNotice.Queued(kind)
                is ActionOutcome.Rejected -> ActionNotice.Rejected(kind, outcome.code)
                ActionOutcome.NotSaved -> ActionNotice.NotSaved(kind)
                ActionOutcome.SessionEnded -> ActionNotice.Rejected(kind, ApiErrorCode.UNAUTHENTICATED)
            }
            val delivered = notice is ActionNotice.Sent || notice is ActionNotice.Queued
            _state.update {
                it.copy(
                    busy = false,
                    notice = notice,
                    noteDraft = if (kind == IncidentAction.NOTE && delivered) "" else it.noteDraft,
                )
            }
            if (notice is ActionNotice.Sent || notice is ActionNotice.Rejected) load(silent = true) // show what the server says now
            if (notice is ActionNotice.Sent) onActed()
        }
    }

    fun dismissNotice() {
        _state.update { it.copy(notice = null) }
    }
}
