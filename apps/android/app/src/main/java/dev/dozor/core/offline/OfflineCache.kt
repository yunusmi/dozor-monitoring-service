package dev.dozor.core.offline

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import java.io.IOException

/** Whose data a slot holds: the account (`region|userId`, as [dev.dozor.core.company.CompanyStore] names it) and the company. */
data class CacheScope(val owner: String, val companyId: String)

/**
 * Taken when a load starts, together with the scope generation of the view model. A write with a ticket of an older scope (a sign-out,
 * a company switch or a lost company in between) is refused, so a late answer never lands in the cache of the next scope.
 */
class CacheTicket internal constructor(val scope: CacheScope, internal val epoch: Long)

/** What the cache gave back, with the time the server answered it ([savedAtMillis], the phone's clock). */
data class Cached<T>(val value: T, val savedAtMillis: Long)

/** One slot per list. Only the last answer of each list is kept. */
enum class CacheSlot(val fileName: String) {
    INCIDENTS_OPEN("incidents_open"),
    INCIDENTS_MINE("incidents_mine"),
    INCIDENTS_ALL("incidents_all"),
    SERVICES("services"),
    ONCALL("oncall"),
}

/** Where the slots live. One string per slot; the cache does the rest. */
interface OfflineStorage {
    /** Null when the slot is absent or larger than [maxBytes] (never read into memory then). */
    suspend fun read(name: String, maxBytes: Int): String?

    suspend fun write(name: String, text: String)

    /** Deletes the slot; throws [IOException] when it is still there. */
    suspend fun delete(name: String)
}

/** Stores nothing: the cache of a build or a test that does not want one. */
object NoOfflineStorage : OfflineStorage {
    override suspend fun read(name: String, maxBytes: Int): String? = null
    override suspend fun write(name: String, text: String) = Unit
    override suspend fun delete(name: String) = Unit
}

/**
 * The last lists the person saw (incidents, services, on call), kept across an app restart so the phone shows something without a
 * connection (BUSINESS_LOGIC: "Мобильное приложение без сети: показывает кэш с временем").
 *
 * Scope: every slot names its account and company ([CacheScope]). The company store moves the cache with the session:
 *  - [adopt] at a session start: nothing is current until a company is chosen; slots of any other account are deleted;
 *  - [enter] when a company is chosen: slots of any other scope are deleted;
 *  - [wipe] at sign-out, when the company is left (a switch or a lost membership) and on an account change.
 * A read or a write is valid only for the current scope and its [CacheTicket], so nothing is ever shown for another company or account.
 *
 * Bounds: a slot older than [maxAgeMillis] is deleted when it is read (it is never shown); a slot larger than [maxBytes] is never written
 * (and the older one of that list is deleted, it would be staler than what the server just said) and never read. An older answer never
 * replaces a newer one. A slot that cannot be decoded counts as absent and is deleted.
 *
 * What is stored: only what the lists show (see the snapshot types of each list), no tokens and no secret values. The files are in the
 * app-private directory, which Android keeps in credential-encrypted storage (file-based encryption) and out of backups
 * (`allowBackup=false`); there is no extra encryption layer, as on iOS, where the queue file uses the system data protection.
 */
class OfflineCache(
    private val storage: OfflineStorage,
    private val clock: () -> Long = System::currentTimeMillis,
    val maxAgeMillis: Long = DEFAULT_MAX_AGE_MILLIS,
    val maxBytes: Int = DEFAULT_MAX_BYTES,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
    /** Where the decoding and the disk work run: never on the caller's thread (a session restore runs on the main thread). */
    private val io: CoroutineDispatcher = Dispatchers.IO,
) {
    private class Current(val scope: CacheScope?, val epoch: Long)

    private val mutex = Mutex()

    @Volatile
    private var current = Current(null, 0)

    /** The ticket for a load that starts now; null when no company is current (nothing is read or written then). */
    fun ticket(): CacheTicket? {
        val c = current
        return c.scope?.let { CacheTicket(it, c.epoch) }
    }

    /** A session of [owner] starts: nothing is current yet, slots of any other account are deleted. */
    suspend fun adopt(owner: String) = withContext(NonCancellable + io) {
        mutex.withLock {
            current = Current(null, current.epoch + 1)
            for (slot in CacheSlot.entries) {
                val stored = envelope(slot) ?: continue
                if (stored.owner != owner) erase(slot)
            }
        }
    }

    /** [next] is the company now: slots of any other scope are deleted. The same scope again changes nothing. */
    suspend fun enter(next: CacheScope) = withContext(NonCancellable + io) {
        mutex.withLock {
            if (current.scope == next) return@withLock
            current = Current(next, current.epoch + 1)
            for (slot in CacheSlot.entries) {
                val stored = envelope(slot) ?: continue
                if (stored.owner != next.owner || stored.org != next.companyId) erase(slot)
            }
        }
    }

    /** Sign-out, a company left, an account change: everything goes, and every ticket taken before is void. Cannot be cancelled. */
    suspend fun wipe() = withContext(NonCancellable + io) {
        mutex.withLock {
            current = Current(null, current.epoch + 1)
            for (slot in CacheSlot.entries) erase(slot)
        }
    }

    /** The slot for [ticket], or null: another scope, a void ticket, too old, from the future, damaged or absent. */
    suspend fun <T> load(ticket: CacheTicket, slot: CacheSlot, serializer: KSerializer<T>): Cached<T>? = withContext(io) {
        mutex.withLock {
            if (!valid(ticket)) return@withLock null
            val stored = envelope(slot) ?: return@withLock null
            if (stored.owner != ticket.scope.owner || stored.org != ticket.scope.companyId) {
                erase(slot) // never happens after enter(); a damaged or foreign slot is not kept around
                return@withLock null
            }
            val age = clock() - stored.savedAt
            if (age > maxAgeMillis || age < -MAX_FUTURE_SKEW_MILLIS) {
                erase(slot)
                return@withLock null
            }
            val value = try {
                CODEC.decodeFromJsonElement(serializer, stored.data)
            } catch (e: IllegalArgumentException) { // SerializationException is one
                erase(slot)
                return@withLock null
            }
            Cached(value, stored.savedAt)
        }
    }

    /** Fire and forget: the screens never wait for the disk. See [saveNow]. */
    fun <T> save(ticket: CacheTicket?, slot: CacheSlot, serializer: KSerializer<T>, value: T, atMillis: Long) {
        if (ticket == null) return
        scope.launch { saveNow(ticket, slot, serializer, value, atMillis) }
    }

    /**
     * Writes [value] answered at [atMillis] if [ticket] is still the current scope and nothing newer is stored. False when refused or
     * when the disk failed (the old slot is then deleted: it would be staler than what the server just said).
     */
    suspend fun <T> saveNow(ticket: CacheTicket, slot: CacheSlot, serializer: KSerializer<T>, value: T, atMillis: Long): Boolean =
        withContext(io) { saveLocked(ticket, slot, serializer, value, atMillis) }

    private suspend fun <T> saveLocked(ticket: CacheTicket, slot: CacheSlot, serializer: KSerializer<T>, value: T, atMillis: Long): Boolean =
        mutex.withLock {
            if (!valid(ticket)) return@withLock false
            // A stored slot "from the future" (the phone's clock was moved back) is never shown by load(), so it counts as absent here
            // too; otherwise it would block every save of this list.
            val old = envelope(slot)?.takeIf { it.savedAt <= clock() + MAX_FUTURE_SKEW_MILLIS }
            if (old != null && old.owner == ticket.scope.owner && old.org == ticket.scope.companyId && old.savedAt > atMillis) {
                return@withLock false // an older answer arrived late
            }
            val text = CODEC.encodeToString(
                Envelope.serializer(),
                Envelope(VERSION, ticket.scope.owner, ticket.scope.companyId, atMillis, CODEC.encodeToJsonElement(serializer, value)),
            )
            if (text.toByteArray(Charsets.UTF_8).size > maxBytes) {
                erase(slot)
                return@withLock false
            }
            try {
                storage.write(slot.fileName, text)
                true
            } catch (e: CancellationException) {
                throw e
            } catch (e: IOException) {
                erase(slot)
                false
            }
        }

    private fun valid(ticket: CacheTicket): Boolean {
        val c = current
        return c.epoch == ticket.epoch && c.scope == ticket.scope
    }

    private suspend fun envelope(slot: CacheSlot): Envelope? {
        val text = try {
            storage.read(slot.fileName, maxBytes)
        } catch (e: CancellationException) {
            throw e
        } catch (e: IOException) {
            null
        } ?: return null
        val parsed = try {
            CODEC.decodeFromString(Envelope.serializer(), text)
        } catch (e: IllegalArgumentException) {
            null
        }
        if (parsed == null || parsed.v != VERSION || parsed.owner.isEmpty() || parsed.org.isEmpty()) {
            erase(slot)
            return null
        }
        return parsed
    }

    /** Deletes a slot; if the file cannot be deleted it is overwritten with nothing readable, so it never comes back. */
    private suspend fun erase(slot: CacheSlot) {
        try {
            storage.delete(slot.fileName)
        } catch (e: CancellationException) {
            throw e
        } catch (e: IOException) {
            try {
                storage.write(slot.fileName, "")
            } catch (e2: IOException) {
                // nothing more to do: the next read finds no valid envelope and tries again
            }
        }
    }

    @Serializable
    private data class Envelope(
        val v: Int = 0,
        val owner: String = "",
        val org: String = "",
        @SerialName("saved_at") val savedAt: Long = 0,
        val data: JsonElement = JsonNull,
    )

    companion object {
        /** Format of the slot files; another value is read as absent. */
        const val VERSION = 1

        /**
         * 24 hours, the same as the age cap of the offline queue: older lists are deleted, never shown (the handoff gives no limit;
         * an explicit parameter).
         */
        const val DEFAULT_MAX_AGE_MILLIS = 24L * 60 * 60 * 1000

        /** 512 KiB per list (the handoff gives no limit; an explicit parameter). 200 incidents take about 100 KiB. */
        const val DEFAULT_MAX_BYTES = 512 * 1024

        /** A slot written "in the future" by more than this (the phone's clock was moved back) is not trusted. */
        const val MAX_FUTURE_SKEW_MILLIS = 5L * 60 * 1000

        private val CODEC = Json { ignoreUnknownKeys = true; encodeDefaults = true }

        /** A cache that keeps nothing (tests, previews, a build that does not wire one). */
        fun disabled(): OfflineCache = OfflineCache(NoOfflineStorage, io = Dispatchers.Unconfined)
    }
}
