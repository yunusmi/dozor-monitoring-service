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
) {
    val failing: Int get() = checks.count { it.state == CheckState.DOWN }
}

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

    fun started(s: ServiceDetailState, action: ServiceAction): ServiceDetailState = s.copy(running = action, result = null)

    fun silenced(s: ServiceDetailState, plan: SilencePlan): ServiceDetailState =
        s.copy(running = null, silencedUntil = plan.endsAtMillis, result = ActionResult.Silenced(plan.endsAtMillis))

    fun ran(s: ServiceDetailState, check: ServiceCheck, report: RunReport): ServiceDetailState =
        s.copy(running = null, result = ActionResult.RunSent(check.target.ifEmpty { check.kind }, report))

    /** Refused: the reason is shown. Otherwise "may have been applied" and the caller reads everything again. */
    fun failed(s: ServiceDetailState, action: ServiceAction, e: ApiException): ServiceDetailState =
        if (isRefusal(e)) {
            s.copy(running = null, result = ActionResult.Refused(action, e.code))
        } else {
            s.copy(running = null, result = ActionResult.MaybeApplied(action))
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

    /** "Тишина 1 ч": one press, one key, one body. [title] is the window title in the app language. */
    fun silence(title: String) {
        val generation = scopeGeneration.value
        if (!ServiceDetailLogic.canStart(_state.value, generation)) return
        val until = _state.value.silencedUntil
        if (until != null && until > clock()) return
        val plan = SilencePlan.make(serviceId, title, clock())
        val key = newKey()
        act(ServiceAction.SILENCE, generation) {
            source.silence(companyId, plan, key)
            return@act { s -> ServiceDetailLogic.silenced(s, plan) }
        }
    }

    /** "Проверить сейчас" on one check. The screen offers only checks [ServiceActionRules.mayRun] allows. */
    fun run(check: ServiceCheck) {
        val generation = scopeGeneration.value
        if (!ServiceDetailLogic.canStart(_state.value, generation)) return
        if (!check.runsOnAgent || _state.value.checks.none { it.id == check.id }) return
        val key = newKey()
        act(ServiceAction.RUN, generation) {
            val report = source.runCheck(companyId, check.id, key)
            return@act { s -> ServiceDetailLogic.ran(s, check, report) }
        }
    }

    fun consumeResult() {
        _state.update { it.copy(result = null) }
    }

    /** Runs [call]; its answer is applied only while the scope is the one the press was made in (a late answer changes nothing). */
    private fun act(action: ServiceAction, generation: Long, call: suspend () -> (ServiceDetailState) -> ServiceDetailState) {
        _state.update { ServiceDetailLogic.started(it, action) }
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
