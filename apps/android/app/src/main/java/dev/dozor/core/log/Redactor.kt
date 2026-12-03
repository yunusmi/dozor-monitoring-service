package dev.dozor.core.log

/**
 * Removes secrets from any text before it can reach a log, a crash report or an error message.
 * The app never logs request or response bodies; this is the second line of defence for text that is logged anyway.
 */
object Redactor {
    const val MASK = "***"

    private val sensitiveKeys =
        "access_token|refresh_token|password|backup_code|backup_codes|code|mfa_ticket|ticket|secret|otpauth_url|token|action_token"

    // "key":"value"  ->  "key":"***"
    private val jsonString = Regex("(?i)\"($sensitiveKeys)\"\\s*:\\s*\"(?:[^\"\\\\]|\\\\.)*\"")

    // "backup_codes":["a","b"]  ->  "backup_codes":"***"
    private val jsonArray = Regex("(?i)\"(backup_codes)\"\\s*:\\s*\\[[^\\]]*\\]")

    // Authorization: Bearer xxx
    private val bearer = Regex("(?i)\\bbearer\\s+[A-Za-z0-9._~+/=-]+")

    // ?token=xxx&code=yyy
    private val query = Regex("(?i)([?&](?:$sensitiveKeys)=)[^&\\s]+")

    // otpauth://totp/...?secret=...
    private val otpauth = Regex("(?i)otpauth://\\S+")

    fun redact(text: String): String {
        var out = text
        out = jsonArray.replace(out) { "\"${it.groupValues[1]}\":\"$MASK\"" }
        out = jsonString.replace(out) { "\"${it.groupValues[1]}\":\"$MASK\"" }
        out = bearer.replace(out, "Bearer $MASK")
        out = query.replace(out) { it.groupValues[1] + MASK }
        out = otpauth.replace(out, "otpauth://$MASK")
        return out
    }
}

/** Debug-only logging that always goes through [Redactor]. The sink is injectable so JVM tests do not need android.util.Log. */
object DozorLog {
    @Volatile
    var sink: ((tag: String, message: String) -> Unit)? = null

    fun d(tag: String, message: String) {
        sink?.invoke(tag, Redactor.redact(message))
    }
}
