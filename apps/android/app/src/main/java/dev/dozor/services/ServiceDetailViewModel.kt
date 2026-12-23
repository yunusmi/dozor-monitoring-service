package dev.dozor.services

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

enum class ServiceAction { SILENCE, RUN }

/** What the screen says about the last action. */
sealed interface ActionResult {
    data class Silenced(val untilMillis: Long) : ActionResult

    /** [report] counts the agents that got the run; null counts: a 2xx the app could not read (still accepted). */
    data class RunSent(val target: String, val report: RunReport) : ActionResult

    /** The server answered a 4xx (or the app refused before sending): nothing was applied. */
    data class Refused(val action: ServiceAction, val code: ApiErrorCode) : ActionResult

    /** No definite answer (no connection, timeout, 5xx, 408): it may have been applied, the screen read everything again. */
    data class MaybeApplied(val action: ServiceAction) : ActionResult
}

data class ServiceDetailState(
    val checks: List<ServiceCheck> = emptyList(),
    /** True once a load finished: "no checks" is not shown before the first answer. */
    val loaded: Boolean = false,
    val loading: Boolean = false,
    val error: ApiErrorCode? = null,
    /** The scope generation the checks were read in; an action after it moved sends nothing. */
    val generation: Long? = null,
    /** The end of a window that silences the service now (read from `GET /maintenance`, or set by a successful press). */
    val silencedUntil: Long? = null,
    /** The action on the wire; one at a time. */
    val running: ServiceAction? = null,
    val result: ActionResult? = null,
    /**
     * The last silence without a definite answer: its frozen body and key. The next press sends exactly them again (while the window
     * has not ended), so a retry never stores a second window. Dropped on success and on a definite refusal.
     */
    val pendingSilence: PendingSilence? = null,
    /** The same for "Проверить сейчас": the check and the key of the last run without a definite answer. */
    val pendingRun: PendingRun? = null,
    /** T-398: the 24 h chart of one check (the first of the list, or the row the person tapped); null without checks. */
    val chart: ChartState? = null,
) {
    val failing: Int get() = checks.count { it.state == CheckState.DOWN }
}

/** The M4 chart of [checkId] over [window]. [buckets] null: not read yet (a re-read of the same check keeps the old bars meanwhile). */
data class ChartState(
    val checkId: String,
    val window: ChartWindow,
    val buckets: List<ResultBucket>? = null,
    val loading: Boolean = true,
    val error: ApiErrorCode? = null,
)

/** The pure state changes of the M4 chart. */
object ServiceChartLogic {
    /** The check to chart: [wanted] while the list still has it, else the first row of the list (failing first), else none. */
    fun checkToChart(checks: List<ServiceCheck>, wanted: String?): ServiceCheck? =
        checks.firstOrNull { it.id == wanted } ?: checks.firstOrNull()

    fun requested(s: ServiceDetailState, checkId: String, window: ChartWindow): ServiceDetailState {
        val keep = s.chart?.takeIf { it.checkId == checkId }?.buckets
        return s.copy(chart = ChartState(checkId, window, buckets = keep, loading = true, error = null))
    }

    /** An answer for a check that is no longer the one charted (the person tapped another row meanwhile) is dropped. */
    fun loaded(s: ServiceDetailState, checkId: String, window: ChartWindow, buckets: List<ResultBucket>): ServiceDetailState {
        val chart = s.chart ?: return s
        if (chart.checkId != checkId) return s
        return s.copy(chart = chart.copy(window = window, buckets = buckets, loading = false, error = null))
    }

    fun failed(s: ServiceDetailState, checkId: String, code: ApiErrorCode): ServiceDetailState {
        val chart = s.chart ?: return s
        if (chart.checkId != checkId) return s
        return s.copy(chart = chart.copy(loading = false, error = code))
    }

    /** No checks any more: no chart. */
    fun cleared(s: ServiceDetailState): ServiceDetailState = s.copy(chart = null)
}

/** One silence attempt: the body and the `Idempotency-Key` it goes out with, the same on every retry. */
data class PendingSilence(val plan: SilencePlan, val key: String)

/** One run attempt of one check. */
data class PendingRun(val checkId: String, val key: String)

/** The pure state changes of M4 (the view model only runs the calls). */
object ServiceDetailLogic {
    /**
     * A definite refusal: the server answered 4xx, so nothing was applied. 408 (the server gave up waiting, the request may still be
     * running) and `idempotency_in_progress` (the first try of this key is still running) are not definite. A local refusal (status 0,
     * `validation_failed`: a malformed id or no company, refused before anything was sent) is definite too.
     */
    fun isRefusal(e: ApiException): Boolean =
        (e.httpStatus in 400..499 && e.httpStatus != 408 && e.code != ApiErrorCode.IDEMPOTENCY_IN_PROGRESS) ||
            (e.httpStatus == 0 && e.code == ApiErrorCode.VALIDATION_FAILED)

    fun loading(s: ServiceDetailState): ServiceDetailState = s.copy(loading = true, error = null)

    fun loaded(s: ServiceDetailState, checks: List<ServiceCheck>, generation: Long): ServiceDetailState =
        s.copy(checks = checks.forDisplay(), loaded = true, loading = false, error = null, generation = generation)

    /** What was on screen stays (with a notice); without anything the error is shown in full. */
    fun loadFailed(s: ServiceDetailState, code: ApiErrorCode): ServiceDetailState = s.copy(loading = false, error = code)

    /** A window read: only a window that is still open counts. A failed read changes nothing (see the view model). */
    fun silenceRead(s: ServiceDetailState, until: Long?, nowMillis: Long): ServiceDetailState =
        s.copy(silencedUntil = until?.takeIf { it > nowMillis })

    /**
     * May [action] start now? Not while another runs, not before the checks were read, not after the scope moved since (another company
     * or session: the data on screen is not the data of the company the call would go to).
     */
    fun canStart(s: ServiceDetailState, generation: Long): Boolean =
        s.running == null && s.loaded && s.generation == generation

    /**
     * What a press of "Тишина 1 ч" sends: the attempt still pending (same body, same key) while its window has not ended, else a new
     * plan from now with a new key. iOS `ServiceDetailStore.silence` does the same.
     */
    fun silenceAttempt(s: ServiceDetailState, serviceId: String, title: String, nowMillis: Long, newKey: () -> String): PendingSilence =
        s.pendingSilence?.takeIf { it.plan.serviceId == serviceId && it.plan.endsAtMillis > nowMillis }
            ?: PendingSilence(SilencePlan.make(serviceId, title, nowMillis), newKey())

    /** The end the confirmation names: the frozen window's when a retry would resend it, else an hour from now. */
    fun proposedEnd(s: ServiceDetailState, serviceId: String, nowMillis: Long): Long =
        s.pendingSilence?.plan?.takeIf { it.serviceId == serviceId && it.endsAtMillis > nowMillis }?.endsAtMillis
            ?: SilencePlan.make(serviceId, "-", nowMillis).endsAtMillis

    /** What a run of [checkId] sends: the pending key of the same check, else a new key. */
    fun runAttempt(s: ServiceDetailState, checkId: String, newKey: () -> String): PendingRun =
        s.pendingRun?.takeIf { it.checkId == checkId } ?: PendingRun(checkId, newKey())

    fun startedSilence(s: ServiceDetailState, attempt: PendingSilence): ServiceDetailState =
        s.copy(running = ServiceAction.SILENCE, result = null, pendingSilence = attempt)

    fun startedRun(s: ServiceDetailState, attempt: PendingRun): ServiceDetailState =
        s.copy(running = ServiceAction.RUN, result = null, pendingRun = attempt)

    fun silenced(s: ServiceDetailState, plan: SilencePlan): ServiceDetailState =
        s.copy(running = null, silencedUntil = plan.endsAtMillis, result = ActionResult.Silenced(plan.endsAtMillis), pendingSilence = null)

    fun ran(s: ServiceDetailState, check: ServiceCheck, report: RunReport): ServiceDetailState =
        s.copy(running = null, result = ActionResult.RunSent(check.target.ifEmpty { check.kind }, report), pendingRun = null)

    /**
     * Refused: the reason is shown and the attempt is dropped (nothing was applied, the next press is a new one). Otherwise "may have
     * been applied": the attempt is kept for the next press and the caller reads everything again.
     */
    fun failed(s: ServiceDetailState, action: ServiceAction, e: ApiException): ServiceDetailState {
        if (!isRefusal(e)) return s.copy(running = null, result = ActionResult.MaybeApplied(action))
        val refused = s.copy(running = null, result = ActionResult.Refused(action, e.code))
        return when (action) {
            ServiceAction.SILENCE -> refused.copy(pendingSilence = null)
            ServiceAction.RUN -> refused.copy(pendingRun = null)
        }
    }
}

/**
 * M4: the checks of one service and its two quick actions, for [companyId] (keyed by user, company, service and environment in the
 * shell, reset when the scope generation moves). Every call names [companyId] itself.
 */
class ServiceDetailViewModel(
    private val source: ServicesSource,
    private val companyId: String,
    private val serviceId: String,
    /** The environment the list showed: the stats of the rows are of it. */
    private val envId: String?,
    private val scopeGeneration: StateFlow<Long>,
    private val clock: () -> Long = System::currentTimeMillis,
    private val onScopeMissing: () -> Unit = {},
    private val newKey: () -> String = { UUID.randomUUID().toString() },
) : ViewModel() {

    private val _state = MutableStateFlow(ServiceDetailState())
    val state: StateFlow<ServiceDetailState> = _state.asStateFlow()

    private var loadJob: Job? = null
    private var actionJob: Job? = null
    private var chartJob: Job? = null
    private var epoch = 0

    init {
        viewModelScope.launch {
            var seen = scopeGeneration.value
            scopeGeneration.collect { g ->
                if (g != seen) {
                    seen = g
                    epoch += 1
                    loadJob?.cancel()
                    actionJob?.cancel()
                    chartJob?.cancel()
                    _state.value = ServiceDetailState()
                }
            }
        }
    }

    /** Reads the checks and the open maintenance window. What is on screen stays until the answer. */
    fun load() {
        val mine = ++epoch
        loadJob?.cancel()
        val generation = scopeGeneration.value
        _state.update(ServiceDetailLogic::loading)
        loadJob = viewModelScope.launch {
            try {
                val checks = source.checks(companyId, serviceId, envId)
                if (mine != epoch || generation != scopeGeneration.value) return@launch
                _state.update { ServiceDetailLogic.loaded(it, checks, generation) }
                chart(_state.value.chart?.checkId)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (mine == epoch && generation == scopeGeneration.value) _state.update { ServiceDetailLogic.loadFailed(it, e.code) }
                if (e.code == ApiErrorCode.NOT_FOUND) onScopeMissing()
                return@launch
            }
            readSilence(mine, generation)
        }
    }

    /**
     * T-398: charts [checkId] (a tapped row) over the last 24 hours; null or a check the list no longer has: the first row. A read
     * that fails leaves the old bars (if any) with a note; an answer for another check or an older scope is dropped.
     */
    fun chart(checkId: String?) {
        val check = ServiceChartLogic.checkToChart(_state.value.checks, checkId)
        chartJob?.cancel()
        if (check == null) {
            _state.update(ServiceChartLogic::cleared)
            return
        }
        val generation = scopeGeneration.value
        val window = ChartWindow.day(clock())
        _state.update { ServiceChartLogic.requested(it, check.id, window) }
        chartJob = viewModelScope.launch {
            try {
                val buckets = source.results(companyId, check.id, envId, window)
                if (generation != scopeGeneration.value) return@launch
                _state.update { ServiceChartLogic.loaded(it, check.id, window, buckets) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (generation == scopeGeneration.value) _state.update { ServiceChartLogic.failed(it, check.id, e.code) }
            }
        }
    }

    private suspend fun readSilence(mine: Int, generation: Long) {
        try {
            val until = source.silencedUntil(companyId, serviceId, clock())
            if (mine != epoch || generation != scopeGeneration.value) return
            _state.update { ServiceDetailLogic.silenceRead(it, until, clock()) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            // Not knowing about a window only means the button stays available; the server refuses nothing for a second window.
        }
    }

    /** The end the confirmation of "Тишина 1 ч" names (the frozen window's on a retry). */
    fun proposedSilenceEnd(): Long = ServiceDetailLogic.proposedEnd(_state.value, serviceId, clock())

    /**
     * "Тишина 1 ч". [title] is the window title in the app language. A press after an answer that was not definite resends the same
     * body with the same key ([ServiceDetailLogic.silenceAttempt]), so the server stores at most one window.
     */
    fun silence(title: String) {
        val generation = scopeGeneration.value
        val now = clock()
        if (!ServiceDetailLogic.canStart(_state.value, generation)) return
        val until = _state.value.silencedUntil
        if (until != null && until > now) return
        val attempt = ServiceDetailLogic.silenceAttempt(_state.value, serviceId, title, now, newKey)
        act(ServiceAction.SILENCE, generation, start = { ServiceDetailLogic.startedSilence(it, attempt) }) {
            source.silence(companyId, attempt.plan, attempt.key)
            return@act { s -> ServiceDetailLogic.silenced(s, attempt.plan) }
        }
    }

    /** "Проверить сейчас" on one check. The screen offers only checks [ServiceActionRules.mayRun] allows. */
    fun run(check: ServiceCheck) {
        val generation = scopeGeneration.value
        if (!ServiceDetailLogic.canStart(_state.value, generation)) return
        if (!check.runsOnAgent || _state.value.checks.none { it.id == check.id }) return
        val attempt = ServiceDetailLogic.runAttempt(_state.value, check.id, newKey)
        act(ServiceAction.RUN, generation, start = { ServiceDetailLogic.startedRun(it, attempt) }) {
            val report = source.runCheck(companyId, check.id, attempt.key)
            return@act { s -> ServiceDetailLogic.ran(s, check, report) }
        }
    }

    fun consumeResult() {
        _state.update { it.copy(result = null) }
    }

    /** Runs [call]; its answer is applied only while the scope is the one the press was made in (a late answer changes nothing). */
    private fun act(
        action: ServiceAction,
        generation: Long,
        start: (ServiceDetailState) -> ServiceDetailState,
        call: suspend () -> (ServiceDetailState) -> ServiceDetailState,
    ) {
        _state.update(start)
        actionJob = viewModelScope.launch {
            try {
                val apply = call()
                if (generation != scopeGeneration.value) return@launch
                _state.update(apply)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (generation != scopeGeneration.value) return@launch
                _state.update { ServiceDetailLogic.failed(it, action, e) }
                if (!ServiceDetailLogic.isRefusal(e)) load()
            }
        }
    }
}
