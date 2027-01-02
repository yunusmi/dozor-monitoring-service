package dev.dozor.core.company

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.offline.CacheScope
import dev.dozor.core.offline.CacheSlot
import dev.dozor.core.offline.MemoryOfflineStorage
import dev.dozor.core.offline.OfflineCache
import dev.dozor.core.offline.OfflineStorage
import dev.dozor.core.offline.Payload
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** T-397: the offline cache follows the company store's scope, and a restart without a connection uses the last choice. */
class CompanyStoreOfflineTest {
    private val acme = Company("a1", "Acme", "acme", "Europe/Moscow", CompanyRole.ENGINEER, EnvScope.All)
    private val companyApp = Company("b2", "CompanyApp", "companyapp", "Europe/Moscow", CompanyRole.ADMIN, EnvScope.All)

    private inner class Source : CompanySource {
        var list: List<Company> = listOf(acme, companyApp)
        var failure: ApiException? = null

        override suspend fun companies(): CompanyList {
            failure?.let { throw it }
            return CompanyList(list, false)
        }

        override suspend fun members(companyId: String): List<CompanyMember> = emptyList()
    }

    private val source = Source()
    private val choices = InMemoryCompanyChoiceStore()
    private val storage = MemoryOfflineStorage()
    private var now = 5_000_000L
    private val cache = OfflineCache(storage, { now }, io = Dispatchers.Unconfined)
    private var left = 0

    private fun newStore(offline: OfflineCache = cache) =
        CompanyStore(source, choices, { now }, CoroutineScope(Dispatchers.Unconfined), onLeft = { left += 1 }, offline = offline)

    private val store = newStore()

    private fun ready(s: CompanyStore = store): CompanyState.Ready = s.state.value as CompanyState.Ready

    /** Saves one slot for whatever scope is current, as a view model would after an answer. */
    private fun saveNow(slot: CacheSlot = CacheSlot.SERVICES): Boolean = runBlocking {
        val ticket = cache.ticket() ?: return@runBlocking false
        cache.saveNow(ticket, slot, Payload.serializer(), Payload(listOf("x")), now)
    }

    private fun loadNow(slot: CacheSlot = CacheSlot.SERVICES): Payload? = runBlocking {
        val ticket = cache.ticket() ?: return@runBlocking null
        cache.load(ticket, slot, Payload.serializer())?.value
    }

    @Test
    fun choosingACompanyEntersItsScope() = runBlocking {
        source.list = listOf(acme)
        store.started("ru", "u-1")
        assertEquals(CacheScope("ru|u-1", "a1"), cache.ticket()?.scope)
        assertTrue(saveNow())
    }

    @Test
    fun aRestartWithoutAConnectionShowsTheLastCompanyUnconfirmedAndItsSavedLists() = runBlocking {
        source.list = listOf(acme, companyApp)
        store.started("ru", "u-1")
        store.select("b2")
        assertTrue(saveNow())

        // The app restarts offline: a new store over the same storage and choice.
        source.failure = ApiException(ApiErrorCode.NETWORK)
        val restartedCache = OfflineCache(storage, { now }, io = Dispatchers.Unconfined)
        val restarted = newStore(restartedCache)
        restarted.started("ru", "u-1")
        val r = ready(restarted)
        assertFalse(r.confirmed)
        assertTrue(restarted.unconfirmed)
        assertEquals("b2", r.company.id)
        assertEquals("CompanyApp", r.company.label)
        assertEquals(CompanyRole.UNKNOWN, r.company.role) // role-gated actions stay hidden until the server says
        assertEquals(EnvScope.Unknown, r.company.envScope)
        assertEquals(listOf(r.company), r.companies) // no switcher offline
        assertEquals("b2", restarted.currentId())
        val ticket = restartedCache.ticket()!!
        assertEquals(Payload(listOf("x")), restartedCache.load(ticket, CacheSlot.SERVICES, Payload.serializer())?.value)
    }

    @Test
    fun theServerConfirmingTheSameCompanyKeepsWhatIsShown() = runBlocking {
        choices.write(StoredChoice("ru|u-1", "b2", "CompanyApp"))
        source.failure = ApiException(ApiErrorCode.TIMEOUT)
        store.started("ru", "u-1")
        assertFalse(ready().confirmed)
        assertTrue(saveNow())
        val g = store.generation.value
        source.failure = null
        store.load()
        assertTrue(ready().confirmed)
        assertEquals(companyApp, ready().company) // the real role and scope now
        assertEquals(g, store.generation.value) // the screens keep their data
        assertEquals(0, left)
        assertNotNull(loadNow())
    }

    @Test
    fun theServerSayingTheCompanyIsGoneWipesItsSavedLists() = runBlocking {
        choices.write(StoredChoice("ru|u-1", "b2", "CompanyApp"))
        source.failure = ApiException(ApiErrorCode.NETWORK)
        store.started("ru", "u-1")
        assertTrue(saveNow())
        source.failure = null
        source.list = listOf(acme)
        store.load()
        assertEquals(CompanyNotice.Lost("CompanyApp"), store.notice.value)
        assertEquals(acme, ready().company)
        assertTrue(storage.files.isEmpty())
        assertNull(loadNow())
    }

    @Test
    fun withoutAStoredChoiceOfThisAccountTheFailureIsShown() = runBlocking {
        choices.write(StoredChoice("ru|u-9", "b2", "CompanyApp")) // another account's choice
        source.failure = ApiException(ApiErrorCode.NETWORK)
        store.started("ru", "u-1")
        assertEquals(CompanyState.Failed(ApiErrorCode.NETWORK), store.state.value)
        assertNull(cache.ticket())
    }

    @Test
    fun anAnswerOfTheServerIsNeverSecondGuessed() = runBlocking {
        choices.write(StoredChoice("ru|u-1", "b2", "CompanyApp"))
        source.failure = ApiException(ApiErrorCode.UNAVAILABLE, 503)
        store.started("ru", "u-1")
        assertEquals(CompanyState.Failed(ApiErrorCode.UNAVAILABLE), store.state.value)
        assertNull(store.currentId())
    }

    @Test
    fun signOutWipesEverythingAndVoidsTicketsOfTheSession() = runBlocking {
        source.list = listOf(acme)
        store.started("ru", "u-1")
        val ticket = cache.ticket()!!
        assertTrue(saveNow(CacheSlot.SERVICES))
        assertTrue(saveNow(CacheSlot.ONCALL))
        store.ended()
        assertTrue(storage.files.isEmpty())
        assertNull(cache.ticket())
        // An answer that was on the wire during the sign-out lands nowhere, also after the same person signs in again.
        store.started("ru", "u-1")
        assertFalse(cache.saveNow(ticket, CacheSlot.SERVICES, Payload.serializer(), Payload(listOf("late")), now))
        assertNull(loadNow())
    }

    @Test
    fun anotherAccountNeverSeesTheListsOfThePreviousOne() = runBlocking {
        source.list = listOf(acme)
        store.started("ru", "u-1")
        assertTrue(saveNow())
        // No sign-out reached the store (a process killed mid-way): the next account's start still drops them.
        store.started("ru", "u-2")
        assertTrue(storage.files.isEmpty())
        assertEquals(CacheScope("ru|u-2", "a1"), cache.ticket()?.scope)
        assertNull(loadNow())
    }

    @Test
    fun switchingCompanyWipesTheOldOnesListsBeforeTheScreensMove() = runBlocking {
        store.started("ru", "u-1")
        store.select("a1")
        val old = cache.ticket()!!
        assertTrue(saveNow())
        store.select("b2")
        assertEquals(1, left)
        assertTrue(storage.files.isEmpty())
        assertEquals(CacheScope("ru|u-1", "b2"), cache.ticket()?.scope)
        assertFalse(cache.saveNow(old, CacheSlot.SERVICES, Payload.serializer(), Payload(listOf("late a1")), now))
        assertTrue(saveNow())
        assertEquals(Payload(listOf("x")), loadNow())
    }

    /** Watches every disk call the cache makes while the store switches company. */
    private class WatchingStorage(private val inner: MemoryOfflineStorage, private val watch: () -> Unit) : OfflineStorage {
        override suspend fun read(name: String, maxBytes: Int): String? = inner.read(name, maxBytes).also { watch() }
        override suspend fun write(name: String, text: String) = inner.write(name, text).also { watch() }
        override suspend fun delete(name: String) = inner.delete(name).also { watch() }
    }

    @Test
    fun aTicketOfTheNewCompanyExistsOnlyOnceRequestsNameIt() = runBlocking {
        // While the cache moves (wipe, enter), whenever a ticket names a company, the header (currentId) already names that company:
        // an old view model's refresh can never take a ticket of the new company for a request that still carries the old one.
        lateinit var watched: CompanyStore
        lateinit var watchedCache: OfflineCache
        val seen = ArrayList<Pair<String?, String?>>()
        watchedCache = OfflineCache(WatchingStorage(storage) {
            seen += watchedCache.ticket()?.scope?.companyId to watched.currentId()
        }, { now }, io = Dispatchers.Unconfined)
        watched = newStore(watchedCache)
        watched.started("ru", "u-1")
        watched.select("a1")
        seen.clear()
        watched.select("b2")
        assertTrue(seen.isNotEmpty())
        for ((ticketCompany, header) in seen) {
            if (ticketCompany != null) assertEquals(ticketCompany, header)
        }
        assertTrue(seen.all { it.second == "b2" }) // the header moved before the cache did
        assertEquals("b2", watchedCache.ticket()?.scope?.companyId)
    }

    @Test
    fun losingTheLastCompanyWipesItsLists() = runBlocking {
        source.list = listOf(acme)
        store.started("ru", "u-1")
        assertTrue(saveNow())
        source.list = emptyList()
        store.load()
        assertEquals(CompanyState.NoCompany, store.state.value)
        assertTrue(storage.files.isEmpty())
        assertNull(cache.ticket())
    }

    @Test
    fun aReReadOfTheSameCompanyKeepsTheLists() = runBlocking {
        source.list = listOf(acme)
        store.started("ru", "u-1")
        val ticket = cache.ticket()!!
        assertTrue(saveNow())
        store.load()
        assertTrue(cache.saveNow(ticket, CacheSlot.ONCALL, Payload.serializer(), Payload(listOf("y")), now)) // still the same scope
        assertNotNull(loadNow())
    }
}
