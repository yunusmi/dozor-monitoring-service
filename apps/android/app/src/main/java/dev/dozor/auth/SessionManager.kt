package dev.dozor.auth

import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiUser
import dev.dozor.core.api.MobileTokens
import dev.dozor.core.storage.StoredSession
import dev.dozor.core.storage.TokenStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

sealed interface SessionState {
    /** The store has not been read yet. */
    data object Loading : SessionState
    data object SignedOut : SessionState
    class SignedIn(val user: ApiUser) : SessionState
}

/**
 * Owns the tokens: storage, expiry, refresh (one at a time) and sign-out.
 * The API client asks it for the access token and tells it when a token was rejected.
 */
class SessionManager(
    private val source: AuthSource,
    private val store: TokenStore,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val mutex = Mutex()
    private val _state = MutableStateFlow<SessionState>(SessionState.Loading)
    val state: StateFlow<SessionState> = _state.asStateFlow()

    /** Reads the store once at start-up. */
    suspend fun restore() {
        val stored = store.read()
        _state.value = if (stored == null) SessionState.SignedOut else SessionState.SignedIn(stored.toUser())
    }

    /** Takes over a session just issued by sign-in, sign-up confirmation or the second factor. */
    suspend fun adopt(session: AuthSession) {
        mutex.withLock {
            store.write(session.toStored())
            _state.value = SessionState.SignedIn(session.user)
        }
    }

    /** The token for the next request; a token about to expire is refreshed first. Null when signed out. */
    suspend fun accessToken(): String? {
        val stored = store.read() ?: return null
        if (stored.accessExpiresAtMillis - clock() > EXPIRY_MARGIN_MILLIS) return stored.accessToken
        return if (refreshIfStale(stored.accessToken)) store.read()?.accessToken else stored.accessToken
    }

    /** A request was answered 401 with [rejectedToken]: true when a newer token is now in the store. */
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
            // The server says the refresh token is dead: the session is over. A network failure keeps the session.
            if (e.isAuthFailure) endLocally()
            false
        }
    }

    /** Sign-out: tell the server (best effort), then forget everything locally whatever the answer was. */
    suspend fun signOut() {
        val stored = store.read()
        if (stored != null) {
            try {
                source.logout(stored.refreshToken)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // Offline or a server error must not keep the user signed in on this device.
            }
        }
        mutex.withLock { endLocally() }
    }

    private suspend fun endLocally() {
        store.clear()
        _state.value = SessionState.SignedOut
    }

    private fun AuthSession.toStored() = StoredSession(
        accessToken = tokens.accessToken,
        refreshToken = tokens.refreshToken,
        accessExpiresAtMillis = clock() + tokens.expiresIn * 1000,
        userId = user.id,
        email = user.email,
        name = user.name,
        locale = user.locale,
        timezone = user.timezone,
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
