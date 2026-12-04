package dev.dozor.services

import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiPaths
import kotlinx.coroutines.CancellationException

/**
 * The services API as the app sees it. Implementations: [HttpServicesSource] and, in the `demo` flavor only,
 * `FakeServicesSource`. Every failure is an [ApiException].
 */
interface ServicesSource {
    /** `GET /environments`. */
    suspend fun environments(): List<ServiceEnvironment>

    /** The services of one environment with their state there. */
    suspend fun services(envId: String): List<ServiceItem>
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

    private companion object {
        const val MAX_PAGES = 5
        val LIST_OF_ENVIRONMENTS = kotlinx.serialization.builtins.ListSerializer(ApiEnvironment.serializer())
    }
}
