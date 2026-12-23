package dev.dozor.incidents

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.offline.OfflineCache
import dev.dozor.core.offline.OfflineStatus
import dev.dozor.services.ChartWindow
import dev.dozor.services.ResultBucket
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
    /** When the data on screen was answered by the server (the phone's clock); null while nothing is shown. */
    val dataAtMillis: Long? = null,
    /** The data on screen comes from the offline cache of an earlier run, not from this run's server answer. */
    val fromCache: Boolean = false,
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
    /**
     * The lists of an earlier run (T-397): a chip shows its saved first page until this run's first answer, and every first page
     * answered is saved for the next run. Scoped by account and company inside the cache.
     */
    private val offline: OfflineCache = OfflineCache.disabled(),
) : ViewModel() {

    private val _state = MutableStateFlow(IncidentsListState())
    val state: StateFlow<IncidentsListState> = _state.asStateFlow()

    private var requestId = 0
    private var job: Job? = null
    private var pages = 0

    /** The server answered the current chip in this run: the cache never replaces what it said. */
    private var answered = false

    init {
        restoreCached()
        // Sign-out or another account: what this view model shows belongs to the old session, drop it at once.
        viewModelScope.launch {
            var seen = scopeGeneration.value
            scopeGeneration.collect { g ->
                if (g != seen) {
                    seen = g
                    requestId += 1
                    job?.cancel()
                    pages = 0
                    answered = false
                    _state.value = IncidentsListState()
                }
            }
        }
    }

    fun setFilter(filter: IncidentFilter) {
        if (filter == _state.value.filter) return
        _state.value = IncidentsListState(filter = filter)
        pages = 0
        answered = false
        restoreCached()
        refresh()
    }

    /** The saved first page of the current chip, unless the server has answered first, the chip changed or the scope moved meanwhile. */
    private fun restoreCached() {
        val ticket = offline.ticket() ?: return
        val filter = _state.value.filter
        val generation = scopeGeneration.value
        viewModelScope.launch {
            val cached = offline.load(ticket, IncidentsCache.slotOf(filter), IncidentsSnapshot.serializer()) ?: return@launch
            if (answered || filter != _state.value.filter || generation != scopeGeneration.value) return@launch
            val restored = IncidentsCache.restore(cached.value)
            _state.update {
                it.copy(items = restored.items, names = restored.names, nextCursor = null, dataAtMillis = cached.savedAtMillis, fromCache = true)
            }
        }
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
                val ticket = offline.ticket()
                val page = repo.list(filter, userId, null)
                val people = peopleOf(page.items)
                if (id != requestId) return@launch
                // The open list is the source of the home-screen widgets (D6); only while this session is still the one that asked.
                if (filter == IncidentFilter.OPEN && generation == scopeGeneration.value) publishWidgets(page.items)
                pages = 1
                answered = true
                val at = clock()
                _state.update {
                    it.copy(
                        items = page.items, nextCursor = page.nextCursor, loading = false, error = null, names = people ?: it.names,
                        dataAtMillis = at, fromCache = false,
                    )
                }
                // Saved for the next run, only while the scope that asked is still the current one (the cache checks the ticket too).
                if (generation == scopeGeneration.value) {
                    val snapshot = IncidentsCache.snapshotOf(page.items, _state.value.names)
                    offline.save(ticket, IncidentsCache.slotOf(filter), IncidentsSnapshot.serializer(), snapshot, at)
                }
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
    /** When the incident on screen was answered by the server (the phone's clock); null while nothing is shown. */
    val dataAtMillis: Long? = null,
    /**
     * The incident on screen is the row of the list ([IncidentPlaceholder]) because the server could not be reached: no timeline yet.
     * Actions still go through the repository, so they are sent or queued like any other (T-394 offline queue).
     */
    val partial: Boolean = false,
    /** T-398: the minutes of the root check (D4 sparkline); null before the first answer, for a manual incident, or without a check. */
    val spark: SparkState? = null,
    /** T-398: the status-page update being written (kept until it was published, never lost on a failure). */
    val statusDraft: String = "",
    val statusState: StatusPageState = StatusPageState.INVESTIGATING,
    val statusBusy: Boolean = false,
    val statusNotice: StatusOutcome? = null,
    /** The last update without a definite answer: the next press of the same update resends its body and key. */
    val pendingStatus: PendingStatus? = null,
    /** T-405: what the last "Позвать на помощь" came to; null when there is nothing to say. */
    val helpNotice: HelpOutcome? = null,
)

/** The sparkline data of [checkId] over [window]. */
data class SparkState(val checkId: String, val window: ChartWindow, val buckets: List<ResultBucket>)

/** The pure rules of the D4 sparkline and of the status-page state changes (the view model only runs the calls). */
object IncidentChartLogic {
    /** The check to draw: the root check of an incident a check opened; none for a manual one. */
    fun checkOf(incident: Incident): String? = if (incident.manual) null else incident.rootCheckId?.takeIf { it.isNotBlank() }

    /** The window ends now while the incident is open, at its resolution once resolved (the last 30 minutes of the outage). */
    fun windowOf(incident: Incident, nowMillis: Long): ChartWindow {
        val resolved = incident.resolvedAtMillis
        val end = if (incident.status == IncidentStatus.RESOLVED && resolved != null && resolved <= nowMillis) resolved else nowMillis
        return ChartWindow.sparkline(end)
    }

    /** A resolved incident's window never moves: read it once. An open one is read again with every refresh. */
    fun needsRead(current: SparkState?, checkId: String, window: ChartWindow, resolved: Boolean): Boolean =
        !(resolved && current != null && current.checkId == checkId && current.window == window)

    fun startedStatus(s: IncidentDetailState, attempt: PendingStatus): IncidentDetailState =
        s.copy(statusBusy = true, statusNotice = null, pendingStatus = attempt)

    /** Published: the draft is cleared. Otherwise it stays; an answer that was not definite keeps the attempt for the next press. */
    fun finishedStatus(s: IncidentDetailState, outcome: StatusOutcome, attempt: PendingStatus): IncidentDetailState =
        s.copy(
            statusBusy = false,
            statusNotice = outcome,
            pendingStatus = StatusPageLogic.pendingAfter(outcome, attempt),
            statusDraft = if (outcome == StatusOutcome.Published) "" else s.statusDraft,
            statusState = if (outcome == StatusOutcome.Published) StatusPageState.INVESTIGATING else s.statusState,
        )
}

/** The row of the list that stands in for an incident whose screen cannot be loaded without a connection (T-397). */
data class IncidentPlaceholder(val incident: Incident, val dataAtMillis: Long)

object IncidentDetailFallback {
    /**
     * A failed load of D4. Nothing loaded yet and no connection: the row of the list stands in, marked [IncidentDetailState.partial]
     * with the time of the list. Only for "no connection": an answer of the server (not found, forbidden) is the truth and is shown
     * as such, and an incident already on screen (fresher than any row) is never replaced.
     */
    fun afterFailure(state: IncidentDetailState, placeholder: IncidentPlaceholder?, code: ApiErrorCode): IncidentDetailState =
        if (state.detail == null && placeholder != null && OfflineStatus.isNoConnection(code)) {
            state.copy(
                detail = IncidentDetail(placeholder.incident, timeline = emptyList(), alertCount = 0),
                loading = false,
                error = code,
                dataAtMillis = placeholder.dataAtMillis,
                partial = true,
            )
        } else {
            state.copy(loading = false, error = code)
        }
}

/** D4: one incident with its timeline and the actions of the bottom sheet. */
class IncidentDetailViewModel(
    private val repo: IncidentsRepository,
    private val incidentId: String,
    /** Called after an action that reached the server or the queue, so the widgets follow (the take tile counts untaken incidents). */
    private val onActed: () -> Unit = {},
    /** Moves when the session or the company changes (T-394). */
    private val scopeGeneration: StateFlow<Long> = repo.sessionGeneration,
    /** The row of the list, shown when the first load finds no connection (T-397); dropped when the scope moves. */
    initialPlaceholder: IncidentPlaceholder? = null,
    private val clock: () -> Long = System::currentTimeMillis,
    private val newKey: () -> String = { java.util.UUID.randomUUID().toString() },
) : ViewModel() {

    private val _state = MutableStateFlow(IncidentDetailState())
    val state: StateFlow<IncidentDetailState> = _state.asStateFlow()

    /** Actions of this incident that wait for a connection. */
    val queued get() = repo.queued

    private var job: Job? = null
    private var sparkJob: Job? = null

    @Volatile
    private var placeholder: IncidentPlaceholder? = initialPlaceholder?.takeIf { it.incident.id == incidentId }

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
                    sparkJob?.cancel()
                    stale = true
                    placeholder = null // it belongs to the old scope as well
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
                val at = clock()
                _state.update { it.copy(detail = detail, loading = false, error = null, dataAtMillis = at, partial = false) }
                repo.connectionRestored()
                loadSpark(detail.incident)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                val stand = placeholder
                _state.update { IncidentDetailFallback.afterFailure(it, stand, e.code) }
            }
        }
    }

    fun act(kind: IncidentAction, minutes: Int? = null, text: String? = null) {
        if (_state.value.busy) return
        // The level the screen shows: a second tap, or a retry after a lost answer, then cannot page one level more.
        val expectLevel: Int? = if (kind == IncidentAction.ESCALATE) _state.value.detail?.incident?.escalationLevel else null
        _state.update { it.copy(busy = true, notice = null, helpNotice = null) }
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

    /**
     * T-405: pages the next escalation level and writes [note] ("help requested by X", composed by the screen in the person's
     * language) to the timeline ([IncidentsRepository.callHelp]). The level sent is the one on screen, so a second press after the level
     * moved pages nobody. Nothing is sent while another action runs or for an incident that is not open.
     */
    fun callHelp(note: String) {
        val s = _state.value
        if (s.busy) return
        val incident = s.detail?.incident ?: return
        if (!HelpRules.offered(incident)) return
        val generation = scopeGeneration.value
        _state.update { it.copy(busy = true, notice = null, helpNotice = null) }
        viewModelScope.launch {
            val outcome = repo.callHelp(incidentId, incident.escalationLevel, note)
            if (generation != scopeGeneration.value) return@launch // another session or company: its state was wiped
            _state.update { it.copy(busy = false, helpNotice = outcome) }
            if (outcome !is HelpOutcome.Queued && outcome !is HelpOutcome.NotSaved) load(silent = true) // what the server says now
            if (outcome is HelpOutcome.Paged) onActed()
        }
    }

    fun dismissHelpNotice() {
        _state.update { it.copy(helpNotice = null) }
    }

    /** T-398: reads the sparkline of the incident's root check. A failed read keeps what is shown (the chart is decoration). */
    private fun loadSpark(incident: Incident) {
        val checkId = IncidentChartLogic.checkOf(incident)
        if (checkId == null) {
            _state.update { it.copy(spark = null) }
            return
        }
        val window = IncidentChartLogic.windowOf(incident, clock())
        val resolved = incident.status == IncidentStatus.RESOLVED
        if (!IncidentChartLogic.needsRead(_state.value.spark, checkId, window, resolved)) return
        val generation = scopeGeneration.value
        sparkJob?.cancel()
        sparkJob = viewModelScope.launch {
            try {
                val buckets = repo.results(checkId, incident.envId, window)
                if (generation != scopeGeneration.value) return@launch
                _state.update { it.copy(spark = SparkState(checkId, window, buckets)) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                // no sparkline update; the incident itself is shown as before
            }
        }
    }

    fun setStatusDraft(text: String) {
        _state.update { it.copy(statusDraft = text.take(StatusPageRules.MAX_MESSAGE)) }
    }

    fun setStatusState(value: StatusPageState) {
        _state.update { it.copy(statusState = value) }
    }

    fun dismissStatusNotice() {
        _state.update { it.copy(statusNotice = null) }
    }

    /**
     * T-398: publishes the draft to the status page, never through the offline queue. Nothing is sent while another publish runs, while
     * the sheet would not offer it ([StatusPageRules.offered]) or for a message the rules refuse (the sheet shows why).
     */
    fun publishStatus() {
        val s = _state.value
        if (s.statusBusy) return
        val incident = s.detail?.incident ?: return
        if (!StatusPageRules.offered(incident, s.partial, s.error)) return
        val message = StatusPageRules.check(s.statusDraft) as? StatusMessage.Ok ?: return
        val generation = scopeGeneration.value
        val attempt = StatusPageLogic.attempt(s.pendingStatus, incidentId, s.statusState, message.text, newKey)
        _state.update { IncidentChartLogic.startedStatus(it, attempt) }
        viewModelScope.launch {
            val outcome = repo.publishStatus(attempt)
            if (generation != scopeGeneration.value) return@launch // another session or company: nothing of it is shown
            _state.update { IncidentChartLogic.finishedStatus(it, outcome, attempt) }
            load(silent = true) // the timeline gets the status_page event, or shows that nothing changed
        }
    }
}
