package dev.dozor.auth

import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiUser
import dev.dozor.core.api.MobileTokens
import dev.dozor.core.storage.StoredSession
import dev.dozor.core.storage.TokenStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

sealed interface SessionState {
    /** The store has not been read yet. */
    data object Loading : SessionState
    data object SignedOut : SessionState
    class SignedIn(val user: ApiUser) : SessionState
}

/**
 * Hears about the life of a session, always one call at a time and in order (the session mutex serializes them).
 * The offline action queue uses it to bind itself to the session owner and to close on sign-out or expiry.
 */
interface SessionObserver {
    /** A session is now active: restored from storage, or just adopted after a sign-in. [region] is the wire name or null. */
    suspend fun started(region: String?, userId: String)

    /** The session is over (sign-out, a dead refresh token). Local tokens are already gone. Must not throw. */
    suspend fun ended()
}

/**
 * Owns the tokens: storage, expiry, refresh (one at a time) and sign-out.
 * The API client asks it for the access token and tells it when a token was rejected.
 *
 * @param appScope outlives every screen; the server-side revoke of a sign-out runs here so a cancelled UI scope cannot drop it.
 */
class SessionManager(
    private val source: AuthSource,
    private val store: TokenStore,
    private val clock: () -> Long = System::currentTimeMillis,
    private val appScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
    private val observer: SessionObserver? = null,
) {
    private val mutex = Mutex()
    private val _state = MutableStateFlow<SessionState>(SessionState.Loading)
    val state: StateFlow<SessionState> = _state.asStateFlow()

    /** The region of the signed-in account (wire name), or null when signed out. Requests use it, not the sign-in picker. */
    @Volatile
    var activeRegion: String? = null
        private set

    /** Reads the store once at start-up. */
    suspend fun restore() {
        mutex.withLock {
            val stored = store.read()
            activeRegion = stored?.region
            if (stored != null) notifyStarted(stored.region, stored.userId)
            _state.value = if (stored == null) SessionState.SignedOut else SessionState.SignedIn(stored.toUser())
        }
    }

    /** Takes over a session just issued by sign-in, sign-up confirmation or the second factor. */
    suspend fun adopt(session: AuthSession, region: String? = null) {
        mutex.withLock {
            store.write(session.toStored(region))
            activeRegion = region
            notifyStarted(region, session.user.id)
            _state.value = SessionState.SignedIn(session.user)
        }
    }

    /** The token for the next request; a token about to expire is refreshed first. Null when signed out. */
    suspend fun accessToken(): String? {
        val stored = store.read() ?: return null
        if (stored.accessExpiresAtMillis - clock() > EXPIRY_MARGIN_MILLIS) return stored.accessToken
        return try {
            if (refreshIfStale(stored.accessToken)) store.read()?.accessToken else null
        } catch (e: ApiException) {
            stored.accessToken // refresh failed for a transient reason: try the old token, the 401 path decides
        }
    }

    /**
     * A request was answered 401 with [rejectedToken]: true when a newer token is now in the store.
     * False when the session is over. Throws the [ApiException] of a transient failure (offline, 5xx, 429) so the caller
     * reports "no connection" instead of "session expired".
     */
    suspend fun onUnauthorized(rejectedToken: String?): Boolean = refreshIfStale(rejectedToken)

    private suspend fun refreshIfStale(staleToken: String?): Boolean = mutex.withLock {
        val current = store.read() ?: return@withLock false
        if (current.accessToken != staleToken) return@withLock true // someone refreshed while we waited
        try {
            val tokens = source.refresh(current.refreshToken)
            store.write(current.withTokens(tokens))
            true
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            // Any 4xx except 429 means the server rejected the refresh token: the session is over.
            if (e.httpStatus in 400..499 && e.httpStatus != 429) {
                endLocally()
                false
            } else {
                throw e
            }
        }
    }

    /**
     * Sign-out. The local part (tokens gone, state SignedOut) cannot be cancelled: leaving a screen mid-call never
     * keeps the user signed in. The server revoke is best effort, on the app scope, with the refresh token that is
     * current at this moment (after any refresh).
     */
    suspend fun signOut() {
        // Everything happens inside NonCancellable, including the launch of the revoke: a cancelled caller would
        // otherwise get a CancellationException when withContext returns and skip whatever came after it.
        withContext(NonCancellable) {
            val ended = mutex.withLock {
                val stored = store.read()
                endLocally()
                stored
            }
            if (ended != null) {
                appScope.launch {
                    try {
                        // The revoke goes to the region of the session that just ended; activeRegion is already null here.
                        source.logout(ended.refreshToken, ended.region)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        // Offline or a server error: the device is already signed out.
                    }
                }
            }
        }
    }

    private suspend fun endLocally() {
        // NonCancellable: a cancelled caller must still finish the local clear and the observer's clean-up.
        withContext(NonCancellable) {
            try {
                store.clear()
            } finally {
                activeRegion = null
                _state.value = SessionState.SignedOut
                try {
                    observer?.ended()
                } catch (e: Exception) {
                    // clean-up of the observer must never keep the user signed in
                }
            }
        }
    }

    private suspend fun notifyStarted(region: String?, userId: String) {
        try {
            observer?.started(region, userId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // a failing observer (a queue file that cannot be read) must not block sign-in
        }
    }

    private fun AuthSession.toStored(region: String?) = StoredSession(
        accessToken = tokens.accessToken,
        refreshToken = tokens.refreshToken,
        accessExpiresAtMillis = clock() + tokens.expiresIn * 1000,
        userId = user.id,
        email = user.email,
        name = user.name,
        locale = user.locale,
        timezone = user.timezone,
        region = region,
    )

    private fun StoredSession.withTokens(t: MobileTokens) = copy(
        accessToken = t.accessToken,
        refreshToken = t.refreshToken,
        accessExpiresAtMillis = clock() + t.expiresIn * 1000,
    )

    private fun StoredSession.toUser() = ApiUser(userId, email, name, locale, timezone)

    private companion object {
        const val EXPIRY_MARGIN_MILLIS = 30_000L
    }
}
