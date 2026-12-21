package dev.dozor.core.company

/**
 * Which requests carry `X-Dozor-Org` (Q-46, T-374; the same rules as `apps/web/src/app/api/client.ts`, `isAccountPath`):
 *  - a company route that does not name its company in the path: yes;
 *  - `/orgs/{org}` and below: no, the path names the company (`POST /orgs`, which creates one, names none and is an account route);
 *  - account routes: no. Sign-in and the other routes without a session (everything under `/auth`, `/invites`, `/heartbeat` and
 *    `/telegram/webhook`), `POST /orgs`, `/me` and `/me/{orgs,sessions,mfa,devices,pairing-code,password,telegram}`.
 *    `/me/shift`, `/me/notification-rules` and `/me/swap-requests` are company routes (role viewer) and do carry it.
 * The API ignores the header on account routes; the app does not send it there, so it never names a company it has nothing to do with.
 */
object CompanyRoutes {
    const val HEADER = "X-Dozor-Org"
    private const val PREFIX = "/api/v1"

    private val NAMES_COMPANY = Regex("^/orgs/[^/?#]+(?:[/?#]|$)")
    private val ACCOUNT = listOf(
        Regex("^/(?:auth|invites|heartbeat)/"),
        Regex("^/telegram/webhook/"),
        Regex("^/orgs$"),
        Regex("^/me$"),
        Regex("^/me/(?:orgs|sessions|mfa|devices|pairing-code|password|telegram)(?:/|$)"),
    )

    /** The path without the `/api/v1` prefix, query and fragment. */
    private fun bare(path: String): String {
        val noQuery = path.substringBefore('?').substringBefore('#')
        return if (noQuery == PREFIX || noQuery.startsWith("$PREFIX/")) noQuery.removePrefix(PREFIX).ifEmpty { "/" } else noQuery
    }

    fun isAccountPath(path: String): Boolean {
        val p = bare(path)
        return ACCOUNT.any { it.containsMatchIn(p) }
    }

    /** Does a request to [path] (a descriptor path, `/api/v1/...`) carry the company header? */
    fun carriesHeader(path: String): Boolean {
        val p = bare(path)
        return !NAMES_COMPANY.containsMatchIn(p) && !isAccountPath(path)
    }
}
