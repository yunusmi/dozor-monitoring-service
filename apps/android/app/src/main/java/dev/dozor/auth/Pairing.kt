package dev.dozor.auth

import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.Region
import kotlinx.serialization.Serializable
import java.io.UnsupportedEncodingException
import java.net.URI
import java.net.URISyntaxException
import java.net.URLDecoder

/*
 * Sign-in by the QR code of the web panel (T-403, Q-126). The web panel asks `POST /me/pairing-code` and shows its `qr_payload`:
 *   dozor://pair?code=dz_pair_<49 base62>[&server=<PUBLIC_URL of that server, an origin>]
 * The app scans it with the Google code scanner, checks it here (pure, JVM-tested) and only then sends the code to
 * `POST /auth/pairing`. The scanned value is untrusted: anything that is not exactly this shape is refused, and a code issued by a
 * server this build does not talk to is refused with that server's host on screen; nothing is sent to it, ever.
 * The code is a credential: it is never logged, never stored, and every type that holds it hides it in `toString`.
 */

/** Where an accepted code goes. */
sealed interface PairingTarget {
    /** The payload names the server of [region] (release builds): the sign-in picker switches to it before the request. */
    data class RegionServer(val region: Region) : PairingTarget

    /** Pairing can only use the current origin. A self-hosted server must always be named. */
    data object CurrentServer : PairingTarget
}

/** What a scanned value turned out to be. */
sealed interface PairingScan {
    class Ready(val code: String, val target: PairingTarget) : PairingScan {
        override fun toString(): String = "Ready($target)"
    }

    /** A well-formed pairing QR of a server this build does not talk to. [host] is for display; null when it is not printable. */
    data class ForeignServer(val host: String?) : PairingScan

    /** Anything else: another QR code, a damaged or malformed payload, an oversize one. */
    data object NotDozor : PairingScan
}

object PairingPayload {
    /** Whole payload. The server's is about 120 characters (code + an origin); the contract allows 4096, the app takes far less. */
    const val MAX_LENGTH = 1024

    /** Query parameters. The server sends two; unknown ones are ignored (an additive server change must not break the app). */
    const val MAX_PARAMS = 8

    /** Shown host, cut at this length. */
    const val MAX_HOST_SHOWN = 80

    /** `dz_pair_` + 43 random + 6 checksum base62 characters: the only form `parseToken(..., 'pairing')` of the API takes. */
    private val CODE = Regex("^dz_pair_[0-9A-Za-z]{49}$")
    private val PRINTABLE_HOST = Regex("^(?:[a-z0-9.-]{1,253}|\\[[0-9a-f:.]{2,45}])$")
    private val LOCAL_HOSTS = setOf(ApiConfig.LOCAL_EMULATOR_HOST, "localhost", "127.0.0.1", "[::1]")

    /**
     * [localBackend]: the build talks only to the local backend (debug). Then a `server` must be a loopback or emulator host
     * (the API's PUBLIC_URL on a developer machine); in release it must match the explicitly selected HTTPS origin.
     */
    fun parse(raw: String?, localBackend: Boolean, current: ApiConfig = ApiConfig.forRegion(Region.RU)): PairingScan {
        if (raw == null || raw.isEmpty() || raw.length > MAX_LENGTH) return PairingScan.NotDozor
        // URLSearchParams percent-encodes everything outside printable ASCII: white space, control or non-ASCII characters are foreign.
        if (raw.any { it.code !in 0x21..0x7E }) return PairingScan.NotDozor
        val uri = uriOf(raw) ?: return PairingScan.NotDozor
        if (!"dozor".equals(uri.scheme, ignoreCase = true) || uri.isOpaque) return PairingScan.NotDozor
        if (!"pair".equals(uri.host, ignoreCase = true) || uri.rawUserInfo != null || uri.port != -1) return PairingScan.NotDozor
        if (!uri.rawPath.isNullOrEmpty() || uri.rawFragment != null) return PairingScan.NotDozor
        val params = queryOf(uri.rawQuery) ?: return PairingScan.NotDozor
        val code = params[KEY_CODE] ?: return PairingScan.NotDozor
        if (!CODE.matches(code)) return PairingScan.NotDozor
        val server = params[KEY_SERVER] ?: return if (current.isCustom) PairingScan.NotDozor else PairingScan.Ready(code, PairingTarget.CurrentServer)
        return serverOf(server, code, localBackend, current)
    }

    private const val KEY_CODE = "code"
    private const val KEY_SERVER = "server"

    private fun uriOf(value: String): URI? =
        try {
            URI(value)
        } catch (e: URISyntaxException) {
            null
        }

    /** `code` and `server` at most once each, every pair `key=value` with a non-empty value; null when broken. */
    private fun queryOf(rawQuery: String?): Map<String, String>? {
        if (rawQuery.isNullOrEmpty()) return null
        val parts = rawQuery.split('&')
        if (parts.size > MAX_PARAMS) return null
        val found = HashMap<String, String>()
        for (part in parts) {
            val eq = part.indexOf('=')
            if (eq <= 0 || eq == part.length - 1) return null
            val key = decode(part.substring(0, eq)) ?: return null
            val value = decode(part.substring(eq + 1)) ?: return null
            if (key != KEY_CODE && key != KEY_SERVER) continue
            if (found.put(key, value) != null) return null
        }
        return found
    }

    private fun decode(value: String): String? =
        try {
            URLDecoder.decode(value, "UTF-8")
        } catch (e: IllegalArgumentException) {
            null
        } catch (e: UnsupportedEncodingException) {
            null
        }

    private fun serverOf(server: String, code: String, localBackend: Boolean, current: ApiConfig): PairingScan {
        if (server.length > MAX_LENGTH || server.any { it.code !in 0x21..0x7E }) return PairingScan.NotDozor
        val uri = uriOf(server) ?: return PairingScan.NotDozor
        val scheme = uri.scheme?.lowercase() ?: return PairingScan.NotDozor
        if (scheme != "https" && scheme != "http") return PairingScan.NotDozor
        val host = uri.host?.lowercase() ?: return PairingScan.NotDozor
        if (uri.isOpaque || uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) return PairingScan.NotDozor
        if (!(uri.rawPath.isNullOrEmpty() || uri.rawPath == "/")) return PairingScan.NotDozor
        if (uri.port < -1 || uri.port > 65535) return PairingScan.NotDozor
        if (localBackend) {
            if (host in LOCAL_HOSTS) return PairingScan.Ready(code, PairingTarget.CurrentServer)
        } else if (scheme == "https" && runCatching { ApiConfig.https(server).origin }.getOrNull() == current.origin) {
            return PairingScan.Ready(code, PairingTarget.CurrentServer)
        }
        return PairingScan.ForeignServer(shownHost(host, uri.port))
    }

    /** `host[:port]` for the screen, only when it is plain ASCII host characters (an IDN shows as its `xn--` form). */
    internal fun shownHost(host: String, port: Int): String? {
        if (!PRINTABLE_HOST.matches(host)) return null
        val full = if (port == -1) host else "$host:$port"
        return if (full.length <= MAX_HOST_SHOWN) full else full.take(MAX_HOST_SHOWN - 1) + "…"
    }
}

/** How long a scanned code is offered for confirmation on this phone (T-230 rule, as the web's `credentialDeadline`). */
object PairingLife {
    /** Used when there is no usable `expires_at`: shorter than the server's life, so the phone never offers a code the server dropped. */
    const val LOCAL_TTL_MS: Long = 5 * 60_000L

    /** The server's life of a pairing code (apps/api AUTH_LIMITS.pairingMs): no hint makes the local life longer. */
    const val SERVER_MAX_MS: Long = 10 * 60_000L

    /**
     * [expiresAtHint] (epoch ms) is a hint only: absent, or not ahead of this clock, gives now + [LOCAL_TTL_MS]; otherwise it is
     * cut at now + [SERVER_MAX_MS] (a slow phone clock). The QR payload carries no `expires_at` today (only the web's answer
     * does), so a scanned code gets the local life.
     */
    fun deadline(expiresAtHint: Long?, now: Long): Long =
        if (expiresAtHint == null || expiresAtHint <= now) now + LOCAL_TTL_MS else minOf(expiresAtHint, now + SERVER_MAX_MS)
}

/** A checked code waiting for the person to confirm the server. Lives in the view model state only. */
class ScannedPairing(val code: String, val target: PairingTarget, val deadline: Long) {
    override fun toString(): String = "ScannedPairing($target)"
}

/** Body of `POST /auth/pairing` (contracts: `PairingRequest`). */
@Serializable
internal class PairingRequest(val code: String) {
    override fun toString(): String = "PairingRequest(***)"
}

/** Why the QR sign-in stopped; shown on the sign-in screen. */
sealed interface PairingIssue {
    data object NotDozor : PairingIssue
    data class ForeignServer(val host: String?) : PairingIssue
    data object Expired : PairingIssue
    data object Rejected : PairingIssue
    data object ScannerUnavailable : PairingIssue
}
