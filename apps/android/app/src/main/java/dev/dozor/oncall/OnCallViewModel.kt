package dev.dozor.oncall

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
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
) : ViewModel() {

    private val _state = MutableStateFlow(OnCallState())
    val state: StateFlow<OnCallState> = _state.asStateFlow()

    private var requestId = 0
    private var job: Job? = null

    init {
        viewModelScope.launch {
            var seen = sessionGeneration.value
            sessionGeneration.collect { g ->
                if (g != seen) {
                    seen = g
                    requestId += 1
                    job?.cancel()
                    _state.value = OnCallState()
                }
            }
        }
    }

    fun selectSchedule(id: String) {
        if (id == _state.value.scheduleId) return
        _state.update { it.copy(scheduleId = id, shifts = emptyList(), loaded = false, error = null) }
        refresh()
    }

    fun refresh(silent: Boolean = false) {
        val id = ++requestId
        job?.cancel()
        val generation = sessionGeneration.value
        if (!silent) _state.update { it.copy(loading = true, error = null) }
        job = viewModelScope.launch {
            try {
                var schedules = _state.value.schedules
                if (schedules.isEmpty() || !silent) schedules = source.schedules()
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
                _state.update { it.copy(schedules = schedules, scheduleId = chosen, shifts = shifts, names = names, loaded = true, loading = false, error = null) }
                if (generation == sessionGeneration.value) publish(schedules.firstOrNull { it.id == chosen }, shifts, now)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (id == requestId) _state.update { it.copy(loading = false, error = e.code) }
            }
        }
    }

    private fun publish(schedule: Schedule?, shifts: List<Shift>, now: Long) {
        if (schedule == null) {
            sink.publishOnCall(userId, null)
            return
        }
        val mine = OnCallLogic.mineCurrentOrNext(shifts, userId, now)
        val onNow = mine != null && mine.contains(now)
        sink.publishOnCall(
            userId,
            OnCallWidgetData(
                onCallNow = onNow,
                atMillis = if (mine == null) null else if (onNow) mine.endMillis else mine.startMillis,
                zoneId = schedule.zoneId,
                updatedAtMillis = now,
            ),
        )
    }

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
