package dev.dozor.profile

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.delay

/** The `/me` of the `demo` flavor and the unit tests: keeps the person in memory and checks the same rules as the contract. */
class FakeProfileSource(
    /** The person signed in now (the session knows it); a different id than the one held starts from this again. */
    private val initial: () -> ProfileMe,
    private val latencyMillis: Long = 0,
) : ProfileSource {

    private var held: ProfileMe? = null

    private var current: ProfileMe
        get() {
            val seed = initial()
            val h = held
            if (h == null || h.id != seed.id) held = seed.copy(mfaEnabled = seed.mfaEnabled ?: false)
            return held!!
        }
        set(value) {
            held = value
        }

    /** Test hook: while true every call fails like a lost connection. */
    @Volatile
    var offline = false

    /** Every change that reached the "server". */
    val changes = ArrayList<ProfileChange>()

    override suspend fun me(): ProfileMe {
        gate()
        return current
    }

    override suspend fun update(change: ProfileChange): ProfileMe {
        gate()
        if (change.name != null && ProfileValidation.name(change.name) != null) throw ApiException(ApiErrorCode.VALIDATION_FAILED, 422, field = "name")
        if (change.locale != null && ProfileValidation.locale(change.locale) != null) throw ApiException(ApiErrorCode.VALIDATION_FAILED, 422, field = "locale")
        if (change.timezone != null && ProfileValidation.timezone(change.timezone) != null) throw ApiException(ApiErrorCode.VALIDATION_FAILED, 422, field = "timezone")
        changes += change
        current = current.copy(
            name = change.name?.trim() ?: current.name,
            locale = change.locale ?: current.locale,
            timezone = change.timezone ?: current.timezone,
        )
        return current
    }

    private suspend fun gate() {
        if (latencyMillis > 0) delay(latencyMillis)
        if (offline) throw ApiException(ApiErrorCode.NETWORK)
    }
}
