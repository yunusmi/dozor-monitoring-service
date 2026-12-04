package dev.dozor.profile

import dev.dozor.core.api.ApiUser
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.ZoneId

/** `GET /me` and the answer of `PATCH /me`. Tolerant: unknown keys are ignored, every field but the id has a default. */
@Serializable
data class ApiMe(
    val id: String,
    val email: String = "",
    val name: String? = null,
    val locale: String = "ru",
    val timezone: String = "UTC",
    @SerialName("mfa_enabled") val mfaEnabled: Boolean = false,
)

data class ProfileMe(
    val id: String,
    val email: String,
    val name: String?,
    val locale: String,
    val timezone: String,
    /** Null while unknown (the session answer does not carry it; `GET /me` does). */
    val mfaEnabled: Boolean?,
) {
    /** The email is the person's own, but it does not belong in a log line. */
    override fun toString(): String = "ProfileMe(id=$id)"
}

fun ApiMe.toDomain() = ProfileMe(
    id = id,
    email = email,
    name = name?.takeIf { it.isNotBlank() },
    locale = if (locale == "en") "en" else "ru",
    timezone = timezone.ifBlank { "UTC" },
    mfaEnabled = mfaEnabled,
)

fun ApiUser.toProfile() = ProfileMe(id, email, name?.takeIf { it.isNotBlank() }, if (locale == "en") "en" else "ru", timezone, null)

/** The fields to change. Null means "leave as is" and is not sent at all (the contract rejects a null name). */
data class ProfileChange(val name: String? = null, val timezone: String? = null, val locale: String? = null) {
    val isEmpty: Boolean get() = name == null && timezone == null && locale == null

    /** Exactly the keys of the contract `UpdateMeRequest` that are set. */
    fun toJson(): JsonObject {
        val map = LinkedHashMap<String, JsonPrimitive>()
        if (name != null) map["name"] = JsonPrimitive(name)
        if (timezone != null) map["timezone"] = JsonPrimitive(timezone)
        if (locale != null) map["locale"] = JsonPrimitive(locale)
        return JsonObject(map)
    }
}

/** Q-62: name, language and time zone are editable. The rules mirror the contract (`Name`, `Locale`, `IanaTimeZone`). */
object ProfileValidation {
    const val NAME_MAX = 120

    enum class Issue { NAME_EMPTY, NAME_TOO_LONG, NAME_CHARS, LOCALE, TIMEZONE }

    fun name(raw: String): Issue? {
        val t = raw.trim()
        return when {
            t.isEmpty() -> Issue.NAME_EMPTY
            t.length > NAME_MAX -> Issue.NAME_TOO_LONG
            t.any { Character.isISOControl(it) } -> Issue.NAME_CHARS
            else -> null
        }
    }

    fun locale(value: String): Issue? = if (value == "ru" || value == "en") null else Issue.LOCALE

    fun timezone(value: String): Issue? = if (TimeZones.isKnown(value)) null else Issue.TIMEZONE

    /** What actually changed against [current]; blank means unchanged. The name is trimmed. */
    fun diff(current: ProfileMe, name: String, locale: String, timezone: String): ProfileChange {
        val n = name.trim()
        return ProfileChange(
            name = if (n != (current.name ?: "")) n else null,
            locale = if (locale != current.locale) locale else null,
            timezone = if (timezone != current.timezone) timezone else null,
        )
    }
}

/** The zones a person can pick: region zones of the JDK plus UTC (no `Etc/` or legacy aliases). */
object TimeZones {
    private val all: List<String> by lazy {
        (ZoneId.getAvailableZoneIds().filter { it.contains('/') && !it.startsWith("Etc/") && !it.startsWith("SystemV/") } + "UTC")
            .distinct()
            .sorted()
    }

    fun list(): List<String> = all

    fun isKnown(id: String): Boolean = id in all

    /** Zones whose name contains [query] (case-insensitive, `_` and space are the same). */
    fun search(query: String): List<String> {
        val q = query.trim().lowercase().replace(' ', '_')
        return if (q.isEmpty()) all else all.filter { it.lowercase().contains(q) }
    }
}
