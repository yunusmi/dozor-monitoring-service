package dev.dozor.core.company

import dev.dozor.auth.SessionObserver
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Names of the people of the current company, for the on-call and incident screens (instead of "Member abcd"). One read of
 * `GET /orgs/{org}/members` per company, kept for [ttlMillis]; another company never gets the names of the one before, because the
 * cache is keyed by the company it was read for. Names are decoration: a failed read answers what is known for that company, or
 * nothing, and never fails the screen.
 */
class MemberDirectory(
    private val source: CompanySource,
    private val currentCompany: () -> String?,
    private val clock: () -> Long = System::currentTimeMillis,
    private val ttlMillis: Long = 5 * 60_000L,
) : SessionObserver {
    private class Entry(val companyId: String, val names: Map<String, String>, val readAt: Long)

    private val lock = Mutex()

    @Volatile
    private var entry: Entry? = null

    /** Display names by user id for the company that is current now (empty without one). */
    suspend fun names(): Map<String, String> {
        val companyId = currentCompany() ?: return emptyMap()
        return lock.withLock {
            val known = entry?.takeIf { it.companyId == companyId }
            if (known != null && clock() - known.readAt in 0 until ttlMillis) return@withLock known.names
            try {
                val names = source.members(companyId).associate { it.userId to it.displayName }
                entry = Entry(companyId, names, clock())
                names
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                known?.names ?: emptyMap()
            } catch (e: IllegalArgumentException) {
                emptyMap() // an id that is not a plain id never reaches the URL
            }
        }
    }

    /** Forgets everything. */
    fun clear() {
        entry = null
    }

    override suspend fun started(region: String?, userId: String) = clear()

    override suspend fun ended() = clear()
}
