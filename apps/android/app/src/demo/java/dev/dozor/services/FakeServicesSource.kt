package dev.dozor.services

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.delay

/**
 * In-memory services for the `demo` flavor and the unit tests: two environments, sixteen services in production (one of them
 * failing, like the mockup "15 of 16 are healthy"), a few dependencies. No network, deterministic.
 */
class FakeServicesSource(private val latencyMillis: Long = 0) : ServicesSource {

    /** Test hook: while true every call fails like a lost connection. */
    @Volatile
    var offline = false

    private val environments = listOf(
        ServiceEnvironment("env-prod", "production", "production"),
        ServiceEnvironment("env-stage", "staging", "staging"),
    )

    private class Def(val id: String, val name: String, val type: String, val team: String?, val prod: ServiceHealth, val deps: List<String> = emptyList())

    private val defs = listOf(
        Def("svc-gateway", "gateway", "http", "Platform", ServiceHealth.CRITICAL, listOf("svc-api")),
        Def("svc-api", "api", "http", "Backend", ServiceHealth.OK, listOf("svc-postgres", "svc-redis")),
        Def("svc-auth", "auth", "http", "Backend", ServiceHealth.OK, listOf("svc-postgres")),
        Def("svc-billing", "billing", "http", "Payments", ServiceHealth.OK, listOf("svc-postgres", "svc-rabbit")),
        Def("svc-notify", "notifications", "http", "Backend", ServiceHealth.OK, listOf("svc-rabbit")),
        Def("svc-mailer", "mailer", "http", "Backend", ServiceHealth.OK),
        Def("svc-search", "search", "http", "Backend", ServiceHealth.OK),
        Def("svc-postgres", "postgres-main", "postgres", "Platform", ServiceHealth.OK),
        Def("svc-redis", "redis-cache", "redis", "Platform", ServiceHealth.OK),
        Def("svc-rabbit", "rabbitmq", "rabbitmq", "Platform", ServiceHealth.OK),
        Def("svc-kafka", "kafka-events", "kafka", "Data", ServiceHealth.OK),
        Def("svc-scheduler", "scheduler", "cron", "Backend", ServiceHealth.OK),
        Def("svc-worker", "worker", "server", "Backend", ServiceHealth.OK),
        Def("svc-status", "status-page", "http", "Platform", ServiceHealth.OK),
        Def("svc-cluster", "k8s-prod", "k8s", "Platform", ServiceHealth.OK),
        Def("svc-backup", "backups", "cron", "Platform", ServiceHealth.OK),
    )

    override suspend fun environments(): List<ServiceEnvironment> {
        gate()
        return environments
    }

    override suspend fun services(envId: String): List<ServiceItem> {
        gate()
        if (environments.none { it.id == envId }) throw ApiException(ApiErrorCode.NOT_FOUND, 404)
        return defs.map { d ->
            val health = if (envId == "env-prod") d.prod else if (d.id == "svc-search") ServiceHealth.NO_DATA else ServiceHealth.OK
            ServiceItem(
                id = d.id,
                name = d.name,
                type = d.type,
                ownerTeam = d.team,
                health = health,
                envs = environments.map { e -> ServiceEnvAddress(e.id, "https://${d.name}.${e.key}.acme.test", true) },
                deps = d.deps.map { ServiceDependency(it, confirmed = it != "svc-redis") },
            )
        }
    }

    private suspend fun gate() {
        if (latencyMillis > 0) delay(latencyMillis)
        if (offline) throw ApiException(ApiErrorCode.NETWORK)
    }
}
