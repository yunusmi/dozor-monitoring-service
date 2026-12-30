package dev.dozor.core.api

import dev.dozor.BuildConfig
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.net.URI
import java.net.URLEncoder
import java.security.MessageDigest

/** The region stays in account and queue keys. It no longer selects a network destination. */
enum class Region(val wire: String) {
    RU("ru"),
    EU("eu");

    val host: String get() = ApiConfig.PRODUCTION_HOST

    companion object {
        // Keep legacy session keys, but offer a choice only between different destinations.
        val hasRegionChoice: Boolean get() = entries.map { it.host }.distinct().size > 1

        fun fromWire(value: String?): Region? = entries.firstOrNull { it.wire == value }
    }
}

/**
 * The origin all requests go to. Two legal shapes only:
 *  - `https://<confirmed host>[:port]`: release and every real build;
 *  - `http://10.0.2.2:<port>`: the local backend as seen from the Android emulator (debug builds).
 * Anything else is rejected at construction, so a mistyped URL can never send tokens over cleartext to a foreign host.
 */
class ApiConfig private constructor(val origin: String, val isLocal: Boolean) {

    /** Separate storage even for the built-in host. Older sessions did not record their origin. */
    val storageId: String by lazy {
        MessageDigest.getInstance("SHA-256").digest(origin.toByteArray()).joinToString("") { "%02x".format(it) }
    }
    val isCustom: Boolean get() = !isLocal && origin != "https://$PRODUCTION_HOST"

    /** Full URL of a path that already starts with `/api/v1` (the descriptor paths of the contracts). */
    fun url(path: String, query: Map<String, String> = emptyMap()): String {
        require(path.startsWith("/")) { "path must start with /" }
        require(!path.contains("..") && !path.contains("//") && !path.contains('?') && !path.contains('#')) { "bad path" }
        val q = if (query.isEmpty()) "" else "?" + query.entries.joinToString("&") { enc(it.key) + "=" + enc(it.value) }
        return origin + path + q
    }

    override fun toString(): String = "ApiConfig($origin)"

    companion object {
        const val PRODUCTION_HOST = BuildConfig.PRODUCTION_HOST
        const val LOCAL_EMULATOR_HOST = "10.0.2.2"

        fun forRegion(region: Region): ApiConfig = ApiConfig("https://${region.host}", isLocal = false)

        /** Require both URI and the actual HTTP client to agree on the destination. */
        fun https(value: String): ApiConfig {
            val text = value.trim()
            require(text.length in 1..300 && text.all { it.code in 33..126 })
            val uri = parse(text)
            require(uri.scheme.equals("https", ignoreCase = true))
            requireBare(uri)
            require(uri.rawPath.isNullOrEmpty() || uri.rawPath == "/")
            val host = requireNotNull(uri.host).lowercase()
            require(host.length <= 253 && !host.endsWith('.') && host.split('.').all { it.length <= 63 })
            val port = uri.port
            require(port == -1 || port in 1..65535)
            require(uri.rawAuthority.equals(host + if (port == -1) "" else ":$port", ignoreCase = true))
            val url = requireNotNull(text.toHttpUrlOrNull())
            require(url.host == host.removeSurrounding("[", "]") && url.port == (if (port == -1) 443 else port))
            return ApiConfig(url.toString().removeSuffix("/"), isLocal = false)
        }

        /** Only `http(s)://10.0.2.2[:port]` with no path, query or user info. */
        fun local(baseUrl: String): ApiConfig {
            val uri = parse(baseUrl)
            require(uri.host == LOCAL_EMULATOR_HOST) { "local backend must be $LOCAL_EMULATOR_HOST" }
            require(uri.scheme == "http" || uri.scheme == "https") { "scheme" }
            requireBare(uri)
            val port = if (uri.port == -1) "" else ":${uri.port}"
            return ApiConfig("${uri.scheme}://${uri.host}$port", isLocal = true)
        }

        /** [localBackendUrl] is blank in release builds: the origin then uses the pinned host. */
        fun of(region: Region, localBackendUrl: String?): ApiConfig =
            if (localBackendUrl.isNullOrBlank()) forRegion(region) else local(localBackendUrl)

        private fun parse(value: String): URI =
            try {
                URI(value.trim())
            } catch (e: java.net.URISyntaxException) {
                throw IllegalArgumentException("bad base url")
            }

        private fun requireBare(uri: URI) {
            require(uri.userInfo == null && uri.query == null && uri.fragment == null) { "base url must be bare" }
            require(uri.path.isNullOrEmpty() || uri.path == "/") { "base url must have no path" }
        }

        private fun enc(value: String): String = URLEncoder.encode(value, "UTF-8").replace("+", "%20")
    }
}

/** Descriptor paths of the contracts used by this app, plus the two the contracts do not have yet (see README, assumptions). */
object ApiPaths {
    const val SIGNUP = "/api/v1/auth/signup"
    const val VERIFY_EMAIL = "/api/v1/auth/verify-email"
    const val LOGIN = "/api/v1/auth/login"
    const val MFA = "/api/v1/auth/mfa"
    const val ME_MFA_SETUP = "/api/v1/me/mfa/setup"
    const val ME_MFA_ENABLE = "/api/v1/me/mfa/enable"

    /** ASSUMPTION: not in packages/contracts yet. Body `{refresh_token}`, answers like a session. */
    const val REFRESH = "/api/v1/auth/refresh"

    const val INCIDENTS = "/api/v1/incidents"
    const val ENVIRONMENTS = "/api/v1/environments"
    const val SERVICES = "/api/v1/services"
    const val SERVICES_GRAPH = "/api/v1/services/graph"
    const val SCHEDULES = "/api/v1/schedules"
    const val ME = "/api/v1/me"
    const val ME_ORGS = "/api/v1/me/orgs"

    private val SAFE_ID = Regex("^[A-Za-z0-9-]{1,64}$")

    /** `/api/v1/orgs/{org}/members`: the company id comes from `GET /me/orgs`; anything but a plain id is refused. */
    fun orgMembers(companyId: String): String {
        require(SAFE_ID.matches(companyId)) { "bad company id" }
        return "/api/v1/orgs/$companyId/members"
    }

    /** `/api/v1/schedules/{id}[/suffix]`: ids come from the server, anything but a plain id is refused. */
    fun schedule(id: String, suffix: String = ""): String {
        require(SAFE_ID.matches(id)) { "bad schedule id" }
        return "$SCHEDULES/$id$suffix"
    }

    /** `/api/v1/incidents/{id}[/suffix]`. The id comes from the server (or a stored queue file): anything but a plain id is refused. */
    fun incident(id: String, suffix: String = ""): String {
        require(Regex("^[A-Za-z0-9-]{1,64}$").matches(id)) { "bad incident id" }
        return "$INCIDENTS/$id$suffix"
    }

    /** ASSUMPTION: not in packages/contracts yet. Body `{refresh_token}` is the credential (no Bearer: the local tokens are gone when this is sent), answers 204. */
    const val LOGOUT = "/api/v1/auth/logout"
}
