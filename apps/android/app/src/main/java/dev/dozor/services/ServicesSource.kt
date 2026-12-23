package dev.dozor.services

import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiPaths
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonElement

/**
 * The services API as the app sees it. Implementations: [HttpServicesSource] and, in the `demo` flavor only,
 * `FakeServicesSource`. Every failure is an [ApiException].
 *
 * The M4 calls name their company ([companyId], `X-Dozor-Org` through `ApiClient.forCompany`), never "the current company": a switch
 * changes the current one before the screen is reset, so a press in between would otherwise act in the other company.
 */
interface ServicesSource {
    /** `GET /environments`. */
    suspend fun environments(): List<ServiceEnvironment>

    /** The services of one environment with their state there. */
    suspend fun services(envId: String): List<ServiceItem>

    /** `GET /services/{id}/checks[?env=]`: the checks of one service with their 24 h stats. */
    suspend fun checks(companyId: String, serviceId: String, envId: String?): List<ServiceCheck>

    /** `POST /maintenance`: "Тишина 1 ч". The answer is ignored (a 2xx is success). */
    suspend fun silence(companyId: String, plan: SilencePlan, idempotencyKey: String)

    /** `GET /maintenance?from=now&to=now`: the end of a window that silences the service now, or null. */
    suspend fun silencedUntil(companyId: String, serviceId: String, nowMillis: Long): Long?

    /** `POST /checks/{id}/run`: "Проверить сейчас" on the agents of the check. */
    suspend fun runCheck(companyId: String, checkId: String, idempotencyKey: String): RunReport

    /**
     * T-398: `GET /checks/{id}/results?env=&from=&to=&step=`, the aggregated points of one check (M4 chart), oldest first. The default
     * (a source that has no results, the demo fake) answers none, so the chart says "no data"; it is a read, nothing fails open.
     */
    suspend fun results(companyId: String, checkId: String, envId: String?, window: ChartWindow): List<ResultBucket> = emptyList()
}

class HttpServicesSource(private val api: ApiClient) : ServicesSource {

    override suspend fun environments(): List<ServiceEnvironment> =
        api.get(ApiPaths.ENVIRONMENTS, LIST_OF_ENVIRONMENTS).map { it.toDomain() }

    override suspend fun services(envId: String): List<ServiceItem> {
        val found = ArrayList<ApiService>()
        var cursor: String? = null
        var pages = 0
        // ASSUMPTION: a few pages of 200 are all a company has (the contract allows 200 per page); a longer list is cut at MAX_PAGES.
        do {
            val query = LinkedHashMap<String, String>()
            query["env"] = envId
            query["limit"] = "200"
            if (cursor != null) query["cursor"] = cursor
            val page = api.get(ApiPaths.SERVICES, ApiServicePage.serializer(), query)
            found += page.items
            cursor = page.nextCursor
            pages += 1
        } while (!cursor.isNullOrEmpty() && pages < MAX_PAGES)
        // The states come from the graph. If only that call fails the list is still useful: every state is "no data".
        val states: Map<String, String?> = try {
            api.get(ApiPaths.SERVICES_GRAPH, ApiServiceGraph.serializer(), mapOf("env" to envId)).nodes.associate { it.id to it.state }
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            emptyMap()
        }
        return found.map { it.toDomain(ServiceHealth.fromWire(states[it.id])) }
    }

    override suspend fun checks(companyId: String, serviceId: String, envId: String?): List<ServiceCheck> {
        val query = if (envId.isNullOrEmpty()) emptyMap() else mapOf("env" to envId)
        return CheckWire.decode(api.forCompany(companyId).get(ServicePaths.checks(serviceId), JsonElement.serializer(), query))
    }

    override suspend fun silence(companyId: String, plan: SilencePlan, idempotencyKey: String) {
        api.forCompany(companyId).postUnit(ServicePaths.MAINTENANCE, plan.body(), MaintenanceBody.serializer(), idempotencyKey = idempotencyKey)
    }

    override suspend fun silencedUntil(companyId: String, serviceId: String, nowMillis: Long): Long? {
        val now = SilencePlan.iso(nowMillis)
        val query = mapOf("from" to now, "to" to now, "limit" to "200")
        return MaintenanceWire.silencedUntil(api.forCompany(companyId).get(ServicePaths.MAINTENANCE, JsonElement.serializer(), query), serviceId, nowMillis)
    }

    override suspend fun runCheck(companyId: String, checkId: String, idempotencyKey: String): RunReport {
        val path = ServicePaths.runCheck(checkId)
        return try {
            RunWire.decode(api.forCompany(companyId).postEmpty(path, JsonElement.serializer(), idempotencyKey = idempotencyKey))
        } catch (e: ApiException) {
            // A 2xx whose body is not JSON: the run was accepted, only the details are unknown. Never shown as a failure.
            if (e.code == ApiErrorCode.MALFORMED_RESPONSE && e.httpStatus in 200..299) RunReport(null, null) else throw e
        }
    }

    override suspend fun results(companyId: String, checkId: String, envId: String?, window: ChartWindow): List<ResultBucket> {
        val path = ResultsWire.path(checkId)
        val query = ResultsWire.query(envId, window.step, window.fromMillis, window.toMillis)
        return ResultsWire.decode(api.forCompany(companyId).get(path, JsonElement.serializer(), query))
    }

    private companion object {
        const val MAX_PAGES = 5
        val LIST_OF_ENVIRONMENTS = kotlinx.serialization.builtins.ListSerializer(ApiEnvironment.serializer())
    }
}
