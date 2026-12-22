package dev.dozor.services

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.company.CompanyRole
import dev.dozor.core.company.EnvScope
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull

/** Paths of M4 (contracts: checks, maintenance). Ids come from the server; anything but a plain id is refused before a request. */
object ServicePaths {
    const val MAINTENANCE = "/api/v1/maintenance"
    private val SAFE_ID = Regex("^[A-Za-z0-9-]{1,64}$")

    /** `GET /services/{id}/checks`. */
    fun checks(serviceId: String): String = "/api/v1/services/${safe(serviceId)}/checks"

    /** `POST /checks/{id}/run`. */
    fun runCheck(checkId: String): String = "/api/v1/checks/${safe(checkId)}/run"

    /** A local refusal: nothing is sent (status 0, the code the server would give a malformed path). */
    private fun safe(id: String): String =
        if (SAFE_ID.matches(id)) id else throw ApiException(ApiErrorCode.VALIDATION_FAILED, field = "params.id")
}

/** The last hourly bar of `stats.recent` (contracts `CheckStats`): what the row says about the check now. */
enum class CheckState { UP, DOWN, NONE }

/** Where a check is meant to run, as far as the scope rule needs it (`env_ids` of a stored check). */
sealed interface CheckEnvs {
    /** `env_ids: null`: every environment of its service. */
    data object OfService : CheckEnvs

    data class Only(val envIds: Set<String>) : CheckEnvs

    /** Missing or malformed: the scope rule cannot be applied, run-now stays hidden. */
    data object Unknown : CheckEnvs
}

/** One row of the M4 list: a stored check reduced to what the screen and the action rules need. */
data class ServiceCheck(
    val id: String,
    val kind: String,
    /** What the check looks at, as data ("GET /health", `host:port`, a schedule); never translated. Empty when the config names nothing. */
    val target: String,
    val intervalS: Int?,
    val runFrom: List<String>,
    val envs: CheckEnvs,
    /** p95 latency of the last 24 hours; null without one (a heartbeat stores none). */
    val p95Ms: Int?,
    val state: CheckState,
) {
    /** The agents of the check (`agent:<uuid>` locations). Cloud regions are never run on demand (T-253). */
    val agentLocations: List<String> get() = runFrom.filter { AGENT_LOCATION.matches(it) }

    /** "Проверить сейчас" has something to ask: at least one agent location, and not a heartbeat (nothing runs a heartbeat). */
    val runsOnAgent: Boolean get() = kind != "heartbeat" && agentLocations.isNotEmpty()

    companion object {
        /** `RunFrom` of the contracts: `agent:` and a lower-case uuid. */
        val AGENT_LOCATION = Regex("^agent:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
    }
}

/** The read side of `GET /services/{id}/checks`: tolerant per row, bounded, never fails open. */
object CheckWire {
    /** `list(Check, 1000)` of the contract. */
    const val MAX_CHECKS = 1000
    const val MAX_TARGET = 200
    private const val MAX_RUN_FROM = 20
    private const val MAX_RECENT = 48
    private val SAFE_ID = Regex("^[A-Za-z0-9-]{1,64}$")

    /** A list the app cannot read at all is `malformed_response`; a row it cannot read (no usable id) is dropped. */
    fun decode(element: JsonElement): List<ServiceCheck> {
        val array = element as? JsonArray ?: throw ApiException(ApiErrorCode.MALFORMED_RESPONSE)
        val seen = HashSet<String>()
        return array.asSequence()
            .take(MAX_CHECKS)
            .mapNotNull { row(it) }
            .filter { seen.add(it.id.lowercase()) }
            .toList()
    }

    fun row(element: JsonElement): ServiceCheck? {
        val o = element as? JsonObject ?: return null
        val id = o.string("id")?.takeIf { SAFE_ID.matches(it) } ?: return null
        val kind = o.string("kind")?.take(32) ?: return null
        val config = o["config"] as? JsonObject ?: JsonObject(emptyMap())
        val runFrom = (o["run_from"] as? JsonArray)
            ?.take(MAX_RUN_FROM)
            ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }
            .orEmpty()
        val stats = o["stats"] as? JsonObject
        val p95 = (stats?.get("p95_ms") as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull?.takeIf { it >= 0 }
        val recent = (stats?.get("recent") as? JsonArray)?.takeLast(MAX_RECENT)
        val last = (recent?.lastOrNull() as? JsonPrimitive)?.takeIf { it.isString }?.content
        return ServiceCheck(
            id = id,
            kind = kind,
            target = target(kind, config).take(MAX_TARGET),
            intervalS = (o["interval_s"] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull?.takeIf { it > 0 },
            runFrom = runFrom,
            envs = envs(o),
            p95Ms = p95,
            state = when (last) {
                "down" -> CheckState.DOWN
                "up" -> CheckState.UP
                else -> CheckState.NONE
            },
        )
    }

    private fun envs(o: JsonObject): CheckEnvs {
        if (!o.containsKey("env_ids")) return CheckEnvs.Unknown
        return when (val v = o["env_ids"]) {
            null, JsonNull -> CheckEnvs.OfService
            is JsonArray -> {
                if (v.size > EnvScope.MAX_ENV_SCOPE) return CheckEnvs.Unknown
                val ids = HashSet<String>()
                for (item in v) {
                    val s = (item as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return CheckEnvs.Unknown
                    if (!SAFE_ID.matches(s)) return CheckEnvs.Unknown
                    ids += s.lowercase()
                }
                // The contract never stores an empty list; one would name no environment, so nothing could be covered by it.
                if (ids.isEmpty()) CheckEnvs.Unknown else CheckEnvs.Only(ids)
            }
            else -> CheckEnvs.Unknown
        }
    }

    private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    private fun text(config: JsonObject, key: String): String {
        val p = config[key] as? JsonPrimitive ?: return ""
        if (p is JsonNull) return ""
        return if (p.isString) p.content else p.intOrNull?.toString() ?: ""
    }

    private fun hostPort(c: JsonObject): String {
        val host = text(c, "host")
        val port = text(c, "port")
        return if (port.isEmpty()) host else "$host:$port"
    }

    /** The row text, as the mockup writes it ("GET /api"); the other kinds as the web list of checks (`targetOf`). */
    fun target(kind: String, c: JsonObject): String = when (kind) {
        "http" -> listOf(text(c, "method"), text(c, "path")).filter { it.isNotEmpty() }.joinToString(" ")
        "ssl", "tcp", "redis" -> hostPort(c)
        "postgres" -> text(c, "db").let { db -> if (db.isEmpty()) hostPort(c) else "${hostPort(c)}/$db" }
        "dns" -> listOf(text(c, "name"), text(c, "type")).filter { it.isNotEmpty() }.joinToString(" \u00b7 ")
        "rabbitmq" -> text(c, "mgmt_url")
        "kafka" -> {
            val brokers = (c["brokers"] as? JsonArray)
                ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content?.takeIf { s -> s.isNotEmpty() } }
                .orEmpty()
            when (brokers.size) {
                0 -> ""
                1 -> brokers[0]
                else -> "${brokers[0]} +${brokers.size - 1}"
            }
        }
        "k8s" -> listOf(text(c, "namespace"), text(c, "selector")).filter { it.isNotEmpty() }.joinToString(" \u00b7 ")
        "node" -> text(c, "url")
        "heartbeat" -> listOf(text(c, "cron"), text(c, "tz")).filter { it.isNotEmpty() }.joinToString(" \u00b7 ")
        else -> ""
    }
}

/** Problems first, otherwise the server's order (stable). */
fun List<ServiceCheck>.forDisplay(): List<ServiceCheck> = sortedBy { if (it.state == CheckState.DOWN) 0 else 1 }

/** The answer of `POST /checks/{id}/run`: how many agents got it, of how many asked. Null counts: a 2xx the app could not read. */
data class RunReport(val sent: Int?, val asked: Int?)

object RunWire {
    fun decode(element: JsonElement): RunReport {
        val runs = ((element as? JsonObject)?.get("runs") as? JsonArray) ?: return RunReport(null, null)
        val outcomes = runs.take(20).map { ((it as? JsonObject)?.get("outcome") as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }
        return RunReport(outcomes.count { it == "sent" }, outcomes.size)
    }
}

/** `POST /maintenance` body (contracts `CreateMaintenanceRequest`, strict: exactly these keys; `repeat` left out). */
@Serializable
data class MaintenanceBody(
    val title: String,
    @SerialName("starts_at") val startsAt: String,
    @SerialName("ends_at") val endsAt: String,
    @SerialName("service_ids") val serviceIds: List<String>,
    val message: String,
    @SerialName("suppress_alerts") val suppressAlerts: Boolean,
)

/** What one press of "Тишина 1 ч" sends: one service, every environment (a window has none of its own), alerts suppressed. */
data class SilencePlan(val serviceId: String, val title: String, val startsAtMillis: Long, val endsAtMillis: Long) {
    fun body(): MaintenanceBody = MaintenanceBody(
        title = title,
        startsAt = iso(startsAtMillis),
        endsAt = iso(endsAtMillis),
        serviceIds = listOf(serviceId),
        message = "",
        suppressAlerts = true,
    )

    companion object {
        const val MINUTES = 60
        const val MAX_TITLE = 200

        fun make(serviceId: String, title: String, nowMillis: Long): SilencePlan {
            // Whole seconds: the window starts now and ends exactly an hour later, whatever the milliseconds of the clock.
            val start = nowMillis - Math.floorMod(nowMillis, 1000L)
            return SilencePlan(serviceId, title.trim().take(MAX_TITLE).ifEmpty { "Silence" }, start, start + MINUTES * 60_000L)
        }

        fun iso(millis: Long): String = java.time.Instant.ofEpochMilli(millis).toString()
    }
}

/**
 * `GET /maintenance?from=now&to=now`: the end of the latest window that silences [serviceId] at [nowMillis] (suppresses alerts, not
 * repeating: the app does not expand repeat rules), or null. Rows the app cannot read are skipped.
 */
object MaintenanceWire {
    fun silencedUntil(element: JsonElement, serviceId: String, nowMillis: Long): Long? {
        val items = ((element as? JsonObject)?.get("items") as? JsonArray) ?: throw ApiException(ApiErrorCode.MALFORMED_RESPONSE)
        val wanted = serviceId.lowercase()
        return items.asSequence().take(200).mapNotNull { it as? JsonObject }.mapNotNull { w ->
            val suppress = (w["suppress_alerts"] as? JsonPrimitive)?.takeIf { !it.isString }?.content == "true"
            val repeat = w["repeat"]
            if (!suppress || (repeat != null && repeat !is JsonNull)) return@mapNotNull null
            val ids = (w["service_ids"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content?.lowercase() }
            if (ids == null || wanted !in ids) return@mapNotNull null
            val starts = instant(w["starts_at"]) ?: return@mapNotNull null
            val ends = instant(w["ends_at"]) ?: return@mapNotNull null
            if (starts <= nowMillis && nowMillis < ends) ends else null
        }.maxOrNull()
    }

    private fun instant(e: JsonElement?): Long? {
        val s = (e as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
        return try {
            java.time.OffsetDateTime.parse(s).toInstant().toEpochMilli()
        } catch (ex: java.time.format.DateTimeParseException) {
            null
        }
    }
}

/**
 * Who may press what (server rules, the server decides again):
 *  - "Тишина 1 ч" is `maintenance.manage`: engineer or above, and never with access limited to some environments (a window has no
 *    environment of its own, the API answers `env_scope_denied`).
 *  - "Проверить сейчас" is `checks.manage` on the stored check: engineer or above, and a limited member must cover every environment of
 *    the check (`env_ids`, or every environment of its service). Only checks with an agent location.
 *  - A role or a scope this release cannot read hides both (owner decision, T-396).
 */
object ServiceActionRules {
    private fun engineerOrAbove(role: CompanyRole): Boolean =
        role == CompanyRole.OWNER || role == CompanyRole.ADMIN || role == CompanyRole.ENGINEER

    fun maySilence(role: CompanyRole, scope: EnvScope): Boolean = engineerOrAbove(role) && scope == EnvScope.All

    /**
     * [serviceEnvIds]: every environment the service lists (enabled or not). For a limited member this is only a pre-filter: the API
     * shows such a reader only the environments in scope (of the check and of its service), so a check that also runs elsewhere looks
     * covered and the server answers `env_scope_denied`, which the screen names ("Нет прав на одно из окружений проверки"). It can
     * hide the button only when what the app sees already shows an environment out of scope, or cannot be read.
     */
    fun mayRun(role: CompanyRole, scope: EnvScope, check: ServiceCheck, serviceEnvIds: Collection<String>): Boolean {
        if (!engineerOrAbove(role) || !check.runsOnAgent) return false
        return when (scope) {
            EnvScope.All -> true
            EnvScope.Unknown -> false
            is EnvScope.Only -> {
                val needed: Set<String> = when (val e = check.envs) {
                    CheckEnvs.OfService -> serviceEnvIds.map { it.lowercase() }.toSet()
                    is CheckEnvs.Only -> e.envIds
                    CheckEnvs.Unknown -> return false
                }
                // No environment to cover is no grant either: the server would find nothing to allow.
                needed.isNotEmpty() && scope.envIds.containsAll(needed)
            }
        }
    }

    /** The checks "Проверить сейчас" may run, in the order of the list. */
    fun runnable(role: CompanyRole, scope: EnvScope, checks: List<ServiceCheck>, serviceEnvIds: Collection<String>): List<ServiceCheck> =
        checks.filter { mayRun(role, scope, it, serviceEnvIds) }
}

/** What the run button does: hidden with no runnable check, runs the only one, or offers a choice. */
sealed interface RunButton {
    data object Hidden : RunButton

    data class Single(val check: ServiceCheck) : RunButton

    data class Pick(val checks: List<ServiceCheck>) : RunButton

    companion object {
        fun of(runnable: List<ServiceCheck>): RunButton = when (runnable.size) {
            0 -> Hidden
            1 -> Single(runnable[0])
            else -> Pick(runnable)
        }
    }
}
