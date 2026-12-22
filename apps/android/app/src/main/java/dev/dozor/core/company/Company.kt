package dev.dozor.core.company

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive

/** The role of the signed-in person in a company (contracts: common ROLES). A role this release does not know is [UNKNOWN]. */
enum class CompanyRole(val wire: String?) {
    OWNER("owner"),
    ADMIN("admin"),
    ENGINEER("engineer"),
    VIEWER("viewer"),
    UNKNOWN(null);

    companion object {
        fun fromWire(value: String?): CompanyRole = entries.firstOrNull { it.wire != null && it.wire == value } ?: UNKNOWN
    }
}

/**
 * The environments the membership reaches (`env_scope` of `GET /me/orgs`, contracts `EnvScope`): `null` on the wire is every
 * environment, a list is only those (an empty list is none, never "all"). The screens hide actions the server would refuse; the server
 * decides again.
 */
sealed interface EnvScope {
    /** `env_scope: null`: every environment of the company. */
    data object All : EnvScope

    /** Only these environments (ids in lower case). */
    data class Only(val envIds: Set<String>) : EnvScope

    /** Missing, malformed or over the bound: nothing is assumed, actions that depend on the scope stay hidden. */
    data object Unknown : EnvScope

    companion object {
        /** `MAX_ENV_SCOPE` of the contracts (`LIMITS.environments`). */
        const val MAX_ENV_SCOPE = 100

        fun fromWire(value: JsonElement?): EnvScope {
            if (value == null) return All
            if (value !is JsonArray || value.size > MAX_ENV_SCOPE) return Unknown
            val ids = HashSet<String>()
            for (item in value) {
                val id = (item as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return Unknown
                if (!SAFE_COMPANY_ID.matches(id)) return Unknown
                ids += id.lowercase()
            }
            return Only(ids)
        }
    }
}

/** One company of the signed-in person, as `GET /me/orgs` lists it. [id] is what `X-Dozor-Org` carries. */
data class Company(
    val id: String,
    val name: String,
    val slug: String,
    val timezone: String,
    val role: CompanyRole,
    /** Unknown unless the server said so (a fake, an answer without the key): scope-gated actions stay hidden. */
    val envScope: EnvScope = EnvScope.Unknown,
) {
    /** What the screens show: the name, or the slug when a server sent an empty name. */
    val label: String get() = name.ifBlank { slug.ifBlank { id } }
}

/** The answer of `GET /me/orgs`: at most [MAX_ME_ORGS] companies; [truncated] says there were more (not shown, a product decision). */
data class CompanyList(val items: List<Company>, val truncated: Boolean)

/** A member of the current company (`GET /orgs/{org}/members`): only what the screens need to name a person. */
data class CompanyMember(val userId: String, val name: String?, val email: String) {
    /** The name, else the email: colleagues see both in the web panel's member list. */
    val displayName: String get() = name?.trim()?.takeIf { it.isNotEmpty() } ?: email

    override fun toString(): String = "CompanyMember($userId)"
}

/** Ids that may go into a header or a path segment: what the server issues (uuids), nothing that could break a URL or a header. */
internal val SAFE_COMPANY_ID = Regex("^[A-Za-z0-9-]{1,64}$")

/** `MAX_ME_ORGS` of packages/contracts/src/me. A longer answer is cut, never trusted to be short. */
const val MAX_ME_ORGS = 200

/** `list(Member, 1000)` of `orgs.members.list`. */
const val MAX_MEMBERS = 1000

// ---- wire (tolerant: unknown keys ignored, every field but the id has a default) ----

@Serializable
internal data class ApiMeOrg(
    val id: String = "",
    val name: String = "",
    val slug: String = "",
    val timezone: String = "UTC",
    val role: String? = null,
    /**
     * Nullable with a non-null default on purpose: JSON `null` (every environment) decodes to Kotlin null, an absent key keeps
     * [ENV_SCOPE_ABSENT] (a string, which [EnvScope.fromWire] reads as unknown). A non-null type would let `coerceInputValues` turn
     * `null` into the default and lose the difference.
     */
    @SerialName("env_scope") val envScope: JsonElement? = ENV_SCOPE_ABSENT,
)

/** The marker of a missing `env_scope`: never a valid scope (a string is neither null nor a list). */
internal val ENV_SCOPE_ABSENT: JsonElement = JsonPrimitive("absent")

@Serializable
internal data class ApiMeOrgs(val items: List<ApiMeOrg> = emptyList(), val truncated: Boolean = false)

@Serializable
internal data class ApiMember(
    @SerialName("user_id") val userId: String = "",
    val email: String = "",
    val name: String? = null,
)

/** Drops entries without a usable id and repeats of an id (the first one wins), and cuts the list at [MAX_ME_ORGS]. */
internal fun ApiMeOrgs.toDomain(): CompanyList {
    val seen = HashSet<String>()
    val companies = items.asSequence()
        .filter { SAFE_COMPANY_ID.matches(it.id) && seen.add(it.id.lowercase()) }
        .take(MAX_ME_ORGS)
        .map { Company(it.id, it.name.trim(), it.slug, it.timezone.ifBlank { "UTC" }, CompanyRole.fromWire(it.role), EnvScope.fromWire(it.envScope)) }
        .toList()
    return CompanyList(companies, truncated || items.size > MAX_ME_ORGS)
}

internal fun List<ApiMember>.toMembers(): List<CompanyMember> =
    asSequence().filter { it.userId.isNotBlank() }.take(MAX_MEMBERS).map { CompanyMember(it.userId, it.name, it.email) }.toList()
