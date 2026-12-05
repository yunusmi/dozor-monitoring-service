package dev.dozor.alerts

import dev.dozor.core.api.ApiClient
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** Body of `POST /me/devices` (contracts me/index.ts `RegisterDeviceRequest`, a strict object: exactly these fields). */
@Serializable
data class RegisterDeviceBody(
    val platform: String,
    @SerialName("push_token") val pushToken: String,
    @SerialName("critical_allowed") val criticalAllowed: Boolean,
) {
    /** The push token addresses this phone: never printed. */
    override fun toString(): String = "RegisterDeviceBody($platform, critical_allowed=$criticalAllowed)"

    companion object {
        const val PLATFORM_ANDROID = "android"
        const val PUSH_TOKEN_MAX = 4096

        /** Null for a token the contract would refuse (empty or too long). */
        fun of(pushToken: String, criticalAllowed: Boolean): RegisterDeviceBody? {
            val token = pushToken.trim()
            if (token.isEmpty() || token.length > PUSH_TOKEN_MAX) return null
            return RegisterDeviceBody(PLATFORM_ANDROID, token, criticalAllowed)
        }
    }
}

/** Tells the server where to send this user's pushes. Every failure is an ApiException. */
fun interface DeviceRegistrar {
    suspend fun register(body: RegisterDeviceBody)
}

/**
 * `POST /me/devices` with the session (T-305 builds the endpoint; the contract has it). The answer (`Device`) is not needed.
 * ASSUMPTION: registering the same push token again updates that device (`critical_allowed`, `last_seen_at`) instead of adding one.
 */
class HttpDeviceRegistrar(private val api: ApiClient) : DeviceRegistrar {
    override suspend fun register(body: RegisterDeviceBody) {
        api.postUnit(PATH, body, RegisterDeviceBody.serializer())
    }

    companion object {
        /** contracts `me.devices.register`; not in ApiPaths (outside this package). */
        const val PATH = "/api/v1/me/devices"
    }
}

/**
 * When to (re-)register: a new FCM token, a new session, or `critical_allowed` changed since the last successful registration.
 * Pure: unit-tested. [lastSent] is what the server last accepted for this user, null when nothing yet.
 */
object RegistrationPolicy {
    data class Sent(val userId: String, val tokenHash: String, val criticalAllowed: Boolean)

    fun needed(userId: String?, pushToken: String?, criticalAllowed: Boolean, lastSent: Sent?): Boolean {
        if (userId == null || pushToken.isNullOrBlank()) return false
        if (lastSent == null) return true
        return lastSent.userId != userId || lastSent.tokenHash != HashedSpentTokens.hash(pushToken) || lastSent.criticalAllowed != criticalAllowed
    }
}
