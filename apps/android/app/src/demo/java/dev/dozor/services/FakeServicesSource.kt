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

    // ---- M4: checks, silence, run now (the company is ignored, like the other fakes: a demo has one data set) ----

    /** Test hook: the next action (silence or run) fails with this, then the hook clears. */
    @Volatile
    var failNextAction: ApiException? = null

    /** Every action that reached the "server": kind, id, Idempotency-Key. */
    val actions: MutableList<Triple<String, String, String>> = java.util.Collections.synchronizedList(ArrayList())

    private val windows = java.util.concurrent.ConcurrentHashMap<String, Long>()

    private fun check(id: String, kind: String, target: String, runFrom: List<String>, p95: Int?, state: CheckState, interval: Int? = 30) =
        ServiceCheck(id, kind, target, interval, runFrom, CheckEnvs.OfService, p95, state)

    private fun checksOf(serviceId: String, envId: String?): List<ServiceCheck> {
        val prod = envId == null || envId == "env-prod"
        val d = defs.firstOrNull { it.id == serviceId } ?: throw ApiException(ApiErrorCode.NOT_FOUND, 404)
        val short = d.id.removePrefix("svc-")
        return when {
            // The mockup's gateway: four endpoints, one failing; two of them run through the agent, so "Проверить сейчас" asks which.
            d.id == "svc-gateway" -> listOf(
                check("chk-gw-api", "http", "GET /api", CLOUD, 92, CheckState.UP),
                check("chk-gw-push", "http", "GET /push-api/health", listOf(AGENT), if (prod) 210 else 120, if (prod) CheckState.DOWN else CheckState.UP),
                check("chk-gw-notify", "http", "GET /notifications-api/health", listOf(AGENT), 140, CheckState.UP),
                check("chk-gw-ping", "http", "POST /api/v1/ping", CLOUD, 61, CheckState.UP),
            )
            d.type == "http" -> listOf(check("chk-$short-health", "http", "GET /health", CLOUD, 80 + short.length * 7, CheckState.UP))
            d.type == "postgres" -> listOf(check("chk-$short", "postgres", "db.internal:5432/main", listOf(AGENT), 18, CheckState.UP))
            d.type == "redis" -> listOf(check("chk-$short", "redis", "cache.internal:6379", listOf(AGENT), 2, CheckState.UP))
            d.type == "cron" -> listOf(check("chk-$short", "heartbeat", "0 3 * * * \u00b7 Europe/Moscow", emptyList(), null, CheckState.UP, interval = null))
            d.type == "k8s" -> emptyList()
            else -> listOf(check("chk-$short", "tcp", "$short.internal:443", CLOUD, 40, CheckState.UP))
        }
    }

    override suspend fun checks(companyId: String, serviceId: String, envId: String?): List<ServiceCheck> {
        gate()
        if (envId != null && environments.none { it.id == envId }) throw ApiException(ApiErrorCode.NOT_FOUND, 404)
        return checksOf(serviceId, envId)
    }

    override suspend fun silence(companyId: String, plan: SilencePlan, idempotencyKey: String) {
        gate()
        failNextAction?.let { failNextAction = null; throw it }
        if (defs.none { it.id == plan.serviceId }) throw ApiException(ApiErrorCode.VALIDATION_FAILED, 400, field = "body.service_ids")
        if (plan.endsAtMillis <= plan.startsAtMillis) throw ApiException(ApiErrorCode.VALIDATION_FAILED, 400, field = "body.ends_at")
        actions += Triple("silence", plan.serviceId, idempotencyKey)
        windows.merge(plan.serviceId, plan.endsAtMillis) { a, b -> maxOf(a, b) }
    }

    override suspend fun silencedUntil(companyId: String, serviceId: String, nowMillis: Long): Long? {
        gate()
        return windows[serviceId]?.takeIf { it > nowMillis }
    }

    override suspend fun runCheck(companyId: String, checkId: String, idempotencyKey: String): RunReport {
        gate()
        failNextAction?.let { failNextAction = null; throw it }
        val check = defs.asSequence().flatMap { checksOf(it.id, null) }.firstOrNull { it.id == checkId }
            ?: throw ApiException(ApiErrorCode.NOT_FOUND, 404)
        // As the API (T-253): a check without an agent location (cloud only, heartbeat) is 409 and nothing is sent.
        if (!check.runsOnAgent) throw ApiException(ApiErrorCode.INVALID_STATE, 409)
        actions += Triple("run", checkId, idempotencyKey)
        return RunReport(sent = check.agentLocations.size, asked = check.agentLocations.size)
    }

    /**
     * T-398, M4 chart: generated hours of the check. The failing gateway endpoint fails for the last two hours in production (the
     * mockup's red last bar); heartbeats have no latency. An unknown check is 404, like the API.
     */
    override suspend fun results(companyId: String, checkId: String, envId: String?, window: ChartWindow): List<ResultBucket> {
        gate()
        val prod = envId == null || envId == "env-prod"
        val check = defs.asSequence().flatMap { checksOf(it.id, envId) }.firstOrNull { it.id == checkId }
            ?: throw ApiException(ApiErrorCode.NOT_FOUND, 404)
        val failingSince = if (prod && check.state == CheckState.DOWN) window.endMillis - 2 * 3_600_000L else null
        val base = if (check.kind == "heartbeat") null else (check.p95Ms ?: 60) * 6 / 10
        return DemoResults.buckets(checkId, window, base, failingSince)
    }

    private suspend fun gate() {
        if (latencyMillis > 0) delay(latencyMillis)
        if (offline) throw ApiException(ApiErrorCode.NETWORK)
    }

    private companion object {
        val CLOUD = listOf("fra", "hel")
        const val AGENT = "agent:aaaaaaaa-0000-4000-8000-000000000001"
    }
}
