package dev.dozor.services

import dev.dozor.core.offline.CacheLimits
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class CachedEnvironment(val id: String, val name: String = "", val key: String = "")

/**
 * One row of M3 as it is kept offline. The environments of the service are kept as ids only (the M4 screen names them and the run
 * button's scope rule needs them); their base URLs are not kept: they are configuration, the list does not show them.
 */
@Serializable
data class CachedService(
    val id: String,
    val name: String = "",
    val type: String = "",
    @SerialName("owner_team") val ownerTeam: String? = null,
    val health: String = "",
    @SerialName("env_ids") val envIds: List<String> = emptyList(),
    @SerialName("env_enabled") val envEnabled: List<Boolean> = emptyList(),
    val deps: List<CachedDependency> = emptyList(),
)

@Serializable
data class CachedDependency(val id: String, val confirmed: Boolean = true)

/** The environment pills, the environment shown and its services. */
@Serializable
data class ServicesSnapshot(
    val environments: List<CachedEnvironment> = emptyList(),
    @SerialName("env_id") val envId: String? = null,
    val items: List<CachedService> = emptyList(),
)

data class RestoredServices(val environments: List<ServiceEnvironment>, val envId: String?, val items: List<ServiceItem>)

object ServicesCache {
    /** The list reads up to 5 pages of 200. */
    const val MAX_ITEMS = 1000

    /** `LIMITS.environments` of the contracts. */
    const val MAX_ENVIRONMENTS = 100

    /** Per service: environments and dependencies kept. */
    const val MAX_PER_SERVICE = 100

    fun snapshotOf(environments: List<ServiceEnvironment>, envId: String?, items: List<ServiceItem>): ServicesSnapshot =
        ServicesSnapshot(
            environments = environments.asSequence().filter { CacheLimits.isSafeId(it.id) }.distinctBy { it.id }.take(MAX_ENVIRONMENTS)
                .map { CachedEnvironment(it.id, it.name, it.key) }.toList(),
            envId = envId?.takeIf { CacheLimits.isSafeId(it) },
            items = items.asSequence().filter { CacheLimits.isSafeId(it.id) }.distinctBy { it.id }.take(MAX_ITEMS).map { s ->
                val envs = s.envs.filter { CacheLimits.isSafeId(it.envId) }.take(MAX_PER_SERVICE)
                CachedService(
                    id = s.id,
                    name = s.name,
                    type = s.type,
                    ownerTeam = s.ownerTeam,
                    health = s.health.wire,
                    envIds = envs.map { it.envId },
                    envEnabled = envs.map { it.enabled },
                    deps = s.deps.filter { CacheLimits.isSafeId(it.dependsOnId) }.take(MAX_PER_SERVICE)
                        .map { CachedDependency(it.dependsOnId, it.confirmed) },
                )
            }.toList(),
        )

    /**
     * Unsafe ids are dropped, the order of the list is kept as it was shown. Null when the snapshot does not name one of its own
     * environments: its services would be shown under the wrong pill.
     */
    fun restore(snapshot: ServicesSnapshot): RestoredServices? {
        val envs = snapshot.environments.asSequence().filter { CacheLimits.isSafeId(it.id) }.distinctBy { it.id }.take(MAX_ENVIRONMENTS)
            .map { ServiceEnvironment(it.id, it.name.ifBlank { it.key.ifBlank { it.id } }, it.key) }.toList()
        val envId = snapshot.envId?.takeIf { wanted -> envs.any { it.id == wanted } } ?: return null
        val items = snapshot.items.asSequence().filter { CacheLimits.isSafeId(it.id) }.distinctBy { it.id }.take(MAX_ITEMS).map { c ->
            val ids = c.envIds.take(MAX_PER_SERVICE)
            ServiceItem(
                id = c.id,
                name = c.name.ifBlank { c.id },
                type = c.type,
                ownerTeam = c.ownerTeam?.takeIf { it.isNotBlank() },
                health = ServiceHealth.fromWire(c.health),
                envs = ids.mapIndexedNotNull { i, id ->
                    if (CacheLimits.isSafeId(id)) ServiceEnvAddress(id, baseUrl = null, enabled = c.envEnabled.getOrElse(i) { true }) else null
                },
                deps = c.deps.asSequence().filter { CacheLimits.isSafeId(it.id) }.take(MAX_PER_SERVICE)
                    .map { ServiceDependency(it.id, it.confirmed) }.toList(),
            )
        }.toList()
        return RestoredServices(envs, envId, items)
    }
}
