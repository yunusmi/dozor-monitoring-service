package dev.dozor.alerts

import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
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
 * When to (re-)register, and what the device then belongs to. Pure: unit-tested.
 * [Sent] is what the server last accepted: the account and API origin, the push token (hashed), `critical_allowed`, and
 * [Sent.ownerSinceMillis], when this account first registered the device (kept across re-registrations of the same owner).
 */
object RegistrationPolicy {
    data class Sent(
        val userId: String,
        val origin: String,
        val tokenHash: String,
        val criticalAllowed: Boolean,
        val ownerSinceMillis: Long,
    ) {
        val owner: DeviceOwner get() = DeviceOwner(userId, origin, ownerSinceMillis)
    }

    fun needed(userId: String?, origin: String?, pushToken: String?, criticalAllowed: Boolean, lastSent: Sent?): Boolean {
        if (userId == null || origin == null || pushToken.isNullOrBlank()) return false
        if (lastSent == null) return true
        return lastSent.userId != userId ||
            lastSent.origin != origin ||
            lastSent.tokenHash != HashedSpentTokens.hash(pushToken) ||
            lastSent.criticalAllowed != criticalAllowed
    }

    /** The record after a successful registration at [nowMillis]: the owner-since time moves only with a new account or origin. */
    fun accepted(userId: String, origin: String, pushToken: String, criticalAllowed: Boolean, lastSent: Sent?, nowMillis: Long): Sent {
        val since = if (lastSent != null && lastSent.userId == userId && lastSent.origin == origin) lastSent.ownerSinceMillis else nowMillis
        return Sent(userId, origin, HashedSpentTokens.hash(pushToken), criticalAllowed, since)
    }
}

/** What the registration reads and writes ([AlertPrefs] on the device, a map in the tests). */
interface RegistrationStore {
    /** The FCM token of this phone, or null before FCM gave one. */
    val pushToken: String?

    /** The account of the current session start (set at its start, cleared at its end); null when nobody is signed in. */
    val sessionUser: String?

    /** What the server last accepted, with its owner ([DeviceOwner]). */
    var lastSent: RegistrationPolicy.Sent?
}

/**
 * `POST /me/devices` for an account when the token, the account, the origin or `critical_allowed` changed since the server last
 * accepted it. One at a time ([lock]): a new token (onNewToken and onRegistered may both fire), the D5 card and a session start can
 * ask together, and each reads its inputs and writes [RegistrationStore.lastSent] inside the lock, so an older call never writes after
 * a newer one. A call for an account that is no longer the session's ([RegistrationStore.sessionUser]), before or after the request,
 * records nothing: the record (and with it [DeviceOwner], which lets the session act on pages) never names an account that did not
 * just register. A failure is retried at the next chance (a session start, a new token, the D5 card coming back to the screen).
 */
class RegistrationSync(
    private val registrar: DeviceRegistrar,
    private val store: RegistrationStore,
    private val origin: () -> String?,
    private val criticalAllowed: () -> Boolean,
    private val clock: () -> Long,
) {
    private val lock = Mutex()

    /** True when the server accepted a registration in this call. */
    suspend fun sync(user: String?): Boolean = lock.withLock {
        if (user == null || user != store.sessionUser) return@withLock false
        val at = origin() ?: return@withLock false
        val token = store.pushToken ?: return@withLock false
        val critical = criticalAllowed()
        val last = store.lastSent
        if (!RegistrationPolicy.needed(user, at, token, critical, last)) return@withLock false
        val body = RegisterDeviceBody.of(token, critical) ?: return@withLock false
        try {
            registrar.register(body)
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            return@withLock false // next chance
        }
        // The session moved during the request (a sign-out, another account, another region): whose token the server got is not
        // known here, so nothing is recorded and the next session start registers again.
        if (user != store.sessionUser || origin() != at) return@withLock false
        store.lastSent = RegistrationPolicy.accepted(user, at, body.pushToken, critical, last, clock())
        true
    }
}
