package dev.dozor.oncall

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.offline.CacheSlot
import dev.dozor.core.offline.OfflineCache
import dev.dozor.widgets.OnCallWidgetData
import dev.dozor.widgets.WidgetSink
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** What the swap sheet reports. */
sealed interface SwapNotice {
    data object Sent : SwapNotice
    class Failed(val code: ApiErrorCode) : SwapNotice
}

data class OnCallState(
    val schedules: List<Schedule> = emptyList(),
    val scheduleId: String? = null,
    val shifts: List<Shift> = emptyList(),
    val names: Map<String, String> = emptyMap(),
    val loaded: Boolean = false,
    val loading: Boolean = true,
    /** The last load failed. With data on screen it is only a small notice; without, the full error. */
    val error: ApiErrorCode? = null,
    val swapBusy: Boolean = false,
    val swapNotice: SwapNotice? = null,
    /** When the data on screen was answered by the server (the phone's clock); null while nothing is shown. */
    val dataAtMillis: Long? = null,
    /** The data on screen comes from the offline cache of an earlier run (T-397). */
    val fromCache: Boolean = false,
) {
    val schedule: Schedule? get() = schedules.firstOrNull { it.id == scheduleId }
}

/** M6 and the duty overview: who is on call now, my shifts, what comes next, and a swap request. */
class OnCallViewModel(
    private val source: OnCallSource,
    private val sessionGeneration: StateFlow<Long>,
    private val userId: String,
    private val sink: WidgetSink = WidgetSink.None,
    private val clock: () -> Long = System::currentTimeMillis,
    /** A list call answered "not found": the company itself may be gone for this person (T-394), the shell re-reads the companies. */
    private val onScopeMissing: () -> Unit = {},
    /** The duty of an earlier run (T-397): shown until this run's first answer, and every answer is saved for the next run. */
    private val offline: OfflineCache = OfflineCache.disabled(),
) : ViewModel() {

    private val _state = MutableStateFlow(OnCallState())
    val state: StateFlow<OnCallState> = _state.asStateFlow()

    private var requestId = 0
    private var job: Job? = null

    /** The server answered in this run: the cache never replaces what it said. */
    private var answered = false

    init {
        restoreCached()
        viewModelScope.launch {
            var seen = sessionGeneration.value
            sessionGeneration.collect { g ->
                if (g != seen) {
                    seen = g
                    requestId += 1
                    job?.cancel()
                    answered = false
                    _state.value = OnCallState()
                }
            }
        }
    }

    /**
     * The saved schedules, the one shown and its shifts, unless the server answered first or the scope moved. The schedule picker
     * appears only with data, so nobody can pick a schedule before this lands.
     */
    private fun restoreCached() {
        val ticket = offline.ticket() ?: return
        val generation = sessionGeneration.value
        viewModelScope.launch {
            val cached = offline.load(ticket, CacheSlot.ONCALL, OnCallSnapshot.serializer()) ?: return@launch
            if (answered || generation != sessionGeneration.value) return@launch
            val restored = OnCallCache.restore(cached.value) ?: return@launch
            _state.update {
                it.copy(
                    schedules = restored.schedules, scheduleId = restored.scheduleId, shifts = restored.shifts, names = restored.names,
                    loaded = true, dataAtMillis = cached.savedAtMillis, fromCache = true,
                )
            }
        }
    }

    fun selectSchedule(id: String) {
        if (id == _state.value.scheduleId) return
        // Another schedule: what is shown (and when it was answered) belongs to the old one.
        _state.update { it.copy(scheduleId = id, shifts = emptyList(), loaded = false, error = null, dataAtMillis = null, fromCache = false) }
        refresh()
    }

    fun refresh(silent: Boolean = false) {
        val id = ++requestId
        job?.cancel()
        val generation = sessionGeneration.value
        val ticket = offline.ticket()
        if (!silent) _state.update { it.copy(loading = true, error = null) }
        job = viewModelScope.launch {
            try {
                var schedules = _state.value.schedules
                // Saved schedules are never trusted for longer than it takes to ask again.
                if (schedules.isEmpty() || !silent || _state.value.fromCache) schedules = source.schedules()
                val chosen = schedules.firstOrNull { it.id == _state.value.scheduleId }?.id ?: schedules.firstOrNull()?.id
                val now = clock()
                val shifts = if (chosen == null) emptyList() else source.timeline(chosen, now - HOUR, now + WINDOW_MILLIS)
                val names = try {
                    source.names()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: ApiException) {
                    _state.value.names // names are decoration: keep what is known
                }
                if (id != requestId) return@launch
                answered = true
                val at = clock()
                _state.update {
                    it.copy(
                        schedules = schedules, scheduleId = chosen, shifts = shifts, names = names, loaded = true, loading = false, error = null,
                        dataAtMillis = at, fromCache = false,
                    )
                }
                if (generation == sessionGeneration.value) {
                    offline.save(ticket, CacheSlot.ONCALL, OnCallSnapshot.serializer(), OnCallCache.snapshotOf(schedules, chosen, shifts, names), at)
                }
                if (generation == sessionGeneration.value) publish(schedules, chosen, shifts, now, generation)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (id == requestId) _state.update { it.copy(loading = false, error = e.code) }
                if (e.code == ApiErrorCode.NOT_FOUND) onScopeMissing()
            } catch (e: IllegalArgumentException) {
                // An id that is not a plain id never reaches the URL: report it like any failed load instead of crashing.
                if (id == requestId) _state.update { it.copy(loading = false, error = ApiErrorCode.UNKNOWN) }
            }
        }
    }

    /**
     * The widget is about ME, not about the schedule on screen: every schedule that lists me is looked at (the one on screen is
     * already loaded), and the widget gets the shift that is running now, else the one that starts first.
     */
    private suspend fun publish(schedules: List<Schedule>, shownId: String?, shown: List<Shift>, now: Long, generation: Long) {
        val mine = schedules.filter { userId in it.memberIds }
        if (schedules.isEmpty() || mine.isEmpty()) {
            sink.publishOnCall(userId, if (schedules.isEmpty()) null else OnCallWidgetData(false, null, schedules.first().zoneId, now))
            return
        }
        var best: Pair<Shift, Schedule>? = null
        var complete = true
        for (schedule in mine) {
            val shifts = if (schedule.id == shownId) shown else try {
                source.timeline(schedule.id, now - HOUR, now + WINDOW_MILLIS)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                complete = false
                continue
            } catch (e: IllegalArgumentException) {
                complete = false
                continue
            }
            val shift = OnCallLogic.mineCurrentOrNext(shifts, userId, now) ?: continue
            val current = best
            if (current == null || rank(shift, now) < rank(current.first, now)) best = shift to schedule
        }
        if (generation != sessionGeneration.value) return
        val pick = best
        // A schedule that could not be read might hold an earlier shift: do not claim "no shifts" then, keep what the widget has.
        if (pick == null && !complete) return
        sink.publishOnCall(
            userId,
            if (pick == null) {
                OnCallWidgetData(false, null, mine.first().zoneId, now)
            } else {
                val (shift, schedule) = pick
                val onNow = shift.contains(now)
                OnCallWidgetData(onNow, if (onNow) shift.endMillis else shift.startMillis, schedule.zoneId, now)
            },
        )
    }

    /** Running now sorts before anything that starts later; then the earlier start. */
    private fun rank(shift: Shift, now: Long): Long = if (shift.contains(now)) Long.MIN_VALUE else shift.startMillis

    /** Offers [shift] (one of mine) to [toUserId]. The notice says how it went; the sheet stays open on a failure. */
    fun requestSwap(shift: Shift, toUserId: String) {
        val schedule = _state.value.schedule ?: return
        if (_state.value.swapBusy) return
        _state.update { it.copy(swapBusy = true, swapNotice = null) }
        val generation = sessionGeneration.value
        viewModelScope.launch {
            val notice: SwapNotice = try {
                source.requestSwap(schedule.id, toUserId, maxOf(shift.startMillis, clock()), shift.endMillis)
                SwapNotice.Sent
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                SwapNotice.Failed(e.code)
            } catch (e: IllegalArgumentException) {
                SwapNotice.Failed(ApiErrorCode.VALIDATION_FAILED) // an id that is not a plain id never reaches the URL
            }
            if (generation == sessionGeneration.value) _state.update { it.copy(swapBusy = false, swapNotice = notice) }
        }
    }

    fun dismissSwapNotice() {
        _state.update { it.copy(swapNotice = null) }
    }

    private companion object {
        const val HOUR = 3_600_000L

        /** Four weeks ahead: enough for "my next shift" in a weekly rotation; the contract allows up to 731 days. */
        const val WINDOW_MILLIS = 28L * 24 * HOUR
    }
}
