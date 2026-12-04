package dev.dozor.profile

import dev.dozor.auth.SessionObserver
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * The signed-in person as the server last said it (name, language, time zone). Other screens read the time zone from here, so
 * a change made on the profile applies at once. It belongs to the session: [ended] empties it, and a late answer for another
 * (or no) session is refused by [set].
 */
class ViewerProfile : SessionObserver {
    private val _me = MutableStateFlow<ProfileMe?>(null)
    val me: StateFlow<ProfileMe?> = _me.asStateFlow()

    @Volatile
    private var activeUser: String? = null

    override suspend fun started(region: String?, userId: String) {
        activeUser = userId
        if (_me.value?.id != userId) _me.value = null
    }

    override suspend fun ended() {
        activeUser = null
        _me.value = null
    }

    /** True when stored. */
    fun set(value: ProfileMe): Boolean {
        if (value.id != activeUser) return false
        _me.value = value
        return true
    }
}
