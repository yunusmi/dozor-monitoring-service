package dev.dozor.services

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.offline.CacheSlot
import dev.dozor.core.offline.OfflineCache
import dev.dozor.widgets.ServicesWidgetData
import dev.dozor.widgets.WidgetSink
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class ServicesState(
    val environments: List<ServiceEnvironment> = emptyList(),
    val envId: String? = null,
    val items: List<ServiceItem> = emptyList(),
    /** True once a load has finished in this session (so "no services" is not shown before the first answer). */
    val loaded: Boolean = false,
    val loading: Boolean = true,
    /** The last load failed. With items on screen it is only a small notice; without, the full error. */
    val error: ApiErrorCode? = null,
    /** When the data on screen was answered by the server (the phone's clock); null while nothing is shown. */
    val dataAtMillis: Long? = null,
    /** The data on screen comes from the offline cache of an earlier run (T-397). */
    val fromCache: Boolean = false,
) {
    val summary: ServicesSummary get() = ServicesSummary.of(items)
}

/** M3: the services of one environment, problems first. */
class ServicesViewModel(
    private val source: ServicesSource,
    private val sessionGeneration: StateFlow<Long>,
    private val userId: String,
    private val sink: WidgetSink = WidgetSink.None,
    private val clock: () -> Long = System::currentTimeMillis,
    /** A list call answered "not found": the company itself may be gone for this person (T-394), the shell re-reads the companies. */
    private val onScopeMissing: () -> Unit = {},
    /** The list of an earlier run (T-397): shown until this run's first answer, and every answer is saved for the next run. */
    private val offline: OfflineCache = OfflineCache.disabled(),
) : ViewModel() {

    private val _state = MutableStateFlow(ServicesState())
    val state: StateFlow<ServicesState> = _state.asStateFlow()

    private var requestId = 0
    private var job: Job? = null

    /** The server answered in this run: the cache never replaces what it said. */
    private var answered = false

    init {
        restoreCached()
        // Sign-out or another account: what this view model shows belongs to the old session, drop it at once.
        viewModelScope.launch {
            var seen = sessionGeneration.value
            sessionGeneration.collect { g ->
                if (g != seen) {
                    seen = g
                    requestId += 1
                    job?.cancel()
                    answered = false
                    _state.value = ServicesState()
                }
            }
        }
    }

    /**
     * The saved list (its environment and services), unless the server answered first or the scope moved. The pills appear only with
     * data, so nobody can pick an environment before this lands.
     */
    private fun restoreCached() {
        val ticket = offline.ticket() ?: return
        val generation = sessionGeneration.value
        viewModelScope.launch {
            val cached = offline.load(ticket, CacheSlot.SERVICES, ServicesSnapshot.serializer()) ?: return@launch
            if (answered || generation != sessionGeneration.value) return@launch
            val restored = ServicesCache.restore(cached.value) ?: return@launch
            _state.update {
                it.copy(
                    environments = restored.environments, envId = restored.envId, items = restored.items, loaded = true,
                    dataAtMillis = cached.savedAtMillis, fromCache = true,
                )
            }
        }
    }

    fun selectEnvironment(id: String) {
        if (id == _state.value.envId) return
        // Another environment: what is shown (and when it was answered) belongs to the old one.
        _state.update { it.copy(envId = id, items = emptyList(), loaded = false, error = null, dataAtMillis = null, fromCache = false) }
        refresh()
    }

    /** [silent]: the periodic refresh; it keeps what is on screen and shows no spinner. */
    fun refresh(silent: Boolean = false) {
        val id = ++requestId
        job?.cancel()
        val generation = sessionGeneration.value
        val ticket = offline.ticket()
        if (!silent) _state.update { it.copy(loading = true, error = null) }
        job = viewModelScope.launch {
            try {
                var envs = _state.value.environments
                // Saved environments are never trusted for longer than it takes to ask again.
                if (envs.isEmpty() || !silent || _state.value.fromCache) envs = source.environments()
                val chosen = ServicesOrder.pickEnvironment(envs, _state.value.envId)
                val items = if (chosen == null) emptyList() else ServicesOrder.forDisplay(source.services(chosen))
                if (id != requestId) return@launch
                answered = true
                val at = clock()
                _state.update {
                    it.copy(
                        environments = envs, envId = chosen, items = items, loaded = true, loading = false, error = null,
                        dataAtMillis = at, fromCache = false,
                    )
                }
                if (generation == sessionGeneration.value) {
                    offline.save(ticket, CacheSlot.SERVICES, ServicesSnapshot.serializer(), ServicesCache.snapshotOf(envs, chosen, items), at)
                }
                if (generation == sessionGeneration.value) publish(envs.firstOrNull { it.id == chosen }, items)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (id == requestId) _state.update { it.copy(loading = false, error = e.code) }
                if (e.code == ApiErrorCode.NOT_FOUND) onScopeMissing()
            }
        }
    }

    private fun publish(env: ServiceEnvironment?, items: List<ServiceItem>) {
        if (env == null) {
            sink.publishServices(userId, null)
            return
        }
        val summary = ServicesSummary.of(items)
        sink.publishServices(
            userId,
            ServicesWidgetData(
                envName = env.name,
                ok = summary.ok,
                total = summary.total,
                bars = items.take(ServicesWidgetData.MAX_BARS).map { it.health == ServiceHealth.OK },
                updatedAtMillis = clock(),
            ),
        )
    }
}
