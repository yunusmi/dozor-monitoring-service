package dev.dozor.services

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Typed mirrors of packages/contracts/src/services and environments. The read side is tolerant: enums arrive as plain
 * strings and are mapped by [ServiceHealth.fromWire], every field but the id has a default, unknown keys are ignored.
 */
@Serializable
data class ApiEnvironment(
    val id: String,
    val name: String = "",
    val key: String = "",
)

@Serializable
data class ApiServiceEnv(
    @SerialName("env_id") val envId: String,
    @SerialName("base_url") val baseUrl: String? = null,
    val enabled: Boolean = true,
)

@Serializable
data class ApiServiceDep(
    @SerialName("depends_on_id") val dependsOnId: String,
    val source: String = "manual",
    val confirmed: Boolean = true,
)

@Serializable
data class ApiService(
    val id: String,
    val name: String = "",
    val type: String = "http",
    @SerialName("owner_team") val ownerTeam: String? = null,
    val envs: List<ApiServiceEnv> = emptyList(),
    val deps: List<ApiServiceDep> = emptyList(),
)

/** `{items, next_cursor}`: keyset page. */
@Serializable
data class ApiServicePage(
    val items: List<ApiService> = emptyList(),
    @SerialName("next_cursor") val nextCursor: String? = null,
)

@Serializable
data class ApiGraphNode(val id: String, val state: String? = null)

/** `GET /services/graph?env=`: the nodes carry the state of a service in that environment. */
@Serializable
data class ApiServiceGraph(val nodes: List<ApiGraphNode> = emptyList())

/** Contract `ServiceState`. An unknown value is "no data": never claim health that was not reported. */
enum class ServiceHealth(val wire: String) {
    OK("ok"),
    WARNING("warning"),
    CRITICAL("critical"),
    NO_DATA("no_data"),
    MAINTENANCE("maintenance");

    companion object {
        fun fromWire(value: String?): ServiceHealth = entries.firstOrNull { it.wire == value } ?: NO_DATA
    }
}

data class ServiceEnvironment(val id: String, val name: String, val key: String)

data class ServiceEnvAddress(val envId: String, val baseUrl: String?, val enabled: Boolean)

data class ServiceDependency(val dependsOnId: String, val confirmed: Boolean)

data class ServiceItem(
    val id: String,
    val name: String,
    val type: String,
    val ownerTeam: String?,
    /** State in the selected environment. */
    val health: ServiceHealth,
    val envs: List<ServiceEnvAddress>,
    val deps: List<ServiceDependency>,
)

fun ApiEnvironment.toDomain() = ServiceEnvironment(id, name.ifBlank { key.ifBlank { id } }, key)

fun ApiService.toDomain(health: ServiceHealth) = ServiceItem(
    id = id,
    name = name.ifBlank { id },
    type = type,
    ownerTeam = ownerTeam?.takeIf { it.isNotBlank() },
    health = health,
    envs = envs.map { ServiceEnvAddress(it.envId, it.baseUrl?.takeIf { u -> u.isNotBlank() }, it.enabled) },
    deps = deps.map { ServiceDependency(it.dependsOnId, it.confirmed) },
)

/** "N of M are fine". Maintenance and no-data services count in the total, not as healthy. */
data class ServicesSummary(val ok: Int, val total: Int) {
    val allOk: Boolean get() = total > 0 && ok == total

    companion object {
        fun of(items: List<ServiceItem>) = ServicesSummary(items.count { it.health == ServiceHealth.OK }, items.size)
    }
}

object ServicesOrder {
    private fun rank(h: ServiceHealth) = when (h) {
        ServiceHealth.CRITICAL -> 0
        ServiceHealth.WARNING -> 1
        ServiceHealth.NO_DATA -> 2
        ServiceHealth.MAINTENANCE -> 3
        ServiceHealth.OK -> 4
    }

    /** Problems first, then by name. */
    fun forDisplay(items: List<ServiceItem>): List<ServiceItem> =
        items.sortedWith(compareBy<ServiceItem> { rank(it.health) }.thenBy { it.name.lowercase() })

    /** The environment to show: the one asked for if it still exists, else the first (the server returns them in creation order). */
    fun pickEnvironment(envs: List<ServiceEnvironment>, wanted: String?): String? =
        envs.firstOrNull { it.id == wanted }?.id ?: envs.firstOrNull()?.id
}
