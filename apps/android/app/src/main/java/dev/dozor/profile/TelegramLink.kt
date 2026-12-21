package dev.dozor.profile

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * `POST /me/telegram/link` (T-302): `{url, expires_at}`. The url carries a one-time code that links a Telegram account to this
 * person, so it is a credential: never logged (no `toString` with it), never stored, opened at once and forgotten.
 */
@Serializable
data class ApiTelegramLink(val url: String = "", @SerialName("expires_at") val expiresAt: String = "") {
    override fun toString(): String = "ApiTelegramLink(***)"
}

/** A link the app is willing to open; only [TelegramLinks.accept] makes one. */
class TelegramLink private constructor(val url: String) {
    override fun toString(): String = "TelegramLink(***)"

    override fun equals(other: Any?): Boolean = other is TelegramLink && other.url == url

    override fun hashCode(): Int = url.hashCode()

    internal companion object {
        fun of(url: String) = TelegramLink(url)
    }
}

object TelegramLinks {
    /** Contract `TelegramLink.url`: `text(200, 1)`. */
    const val MAX_LENGTH = 200

    /**
     * Exactly `https://t.me/<bot>?start=<code>`: a Telegram username and a deep-link payload (the API reads `/start` payloads of
     * up to 100 characters). No other host, scheme, port, path, parameter or fragment: anything else would open something that is
     * not the Dozor bot.
     */
    private val SHAPE = Regex("^https://t\\.me/[A-Za-z0-9_]{1,64}\\?start=[A-Za-z0-9_-]{1,100}$")

    fun accept(raw: String): TelegramLink? =
        if (raw.length <= MAX_LENGTH && SHAPE.matches(raw)) TelegramLink.of(raw) else null

    /** The answer of the server as a link, or `malformed_response` (nothing is opened). */
    fun from(answer: ApiTelegramLink): TelegramLink = accept(answer.url) ?: throw ApiException(ApiErrorCode.MALFORMED_RESPONSE)
}
