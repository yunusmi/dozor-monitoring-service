package dev.dozor.core.storage

import kotlinx.serialization.Serializable

/** What survives a process restart: the tokens and the little the shell needs to render before the first request. */
@Serializable
data class StoredSession(
    val accessToken: String,
    val refreshToken: String,
    /** Wall-clock millis at which the access token expires. */
    val accessExpiresAtMillis: Long,
    val userId: String,
    val email: String,
    val name: String? = null,
    val locale: String = "ru",
    val timezone: String = "UTC",
    /** Wire name of the account's region ("ru" or "eu"); requests while signed in go to it. Null in sessions stored before this field. */
    val region: String? = null,
) {
    override fun toString(): String = "StoredSession(userId=$userId)"
}

/** Persistent home of the session. Implementations encrypt at rest; tests use [InMemoryTokenStore]. */
interface TokenStore {
    suspend fun read(): StoredSession?
    suspend fun write(session: StoredSession)
    suspend fun clear()
}

class InMemoryTokenStore(initial: StoredSession? = null) : TokenStore {
    @Volatile
    private var value: StoredSession? = initial
    override suspend fun read(): StoredSession? = value
    override suspend fun write(session: StoredSession) { value = session }
    override suspend fun clear() { value = null }
}
