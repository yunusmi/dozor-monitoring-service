package dev.dozor.core.offline

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

@Serializable
data class Payload(val items: List<String> = emptyList())

/** The offline cache: scope, tickets, bounds of age and size, order of answers, damaged slots, the file storage. */
class OfflineCacheTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private val storage = MemoryOfflineStorage()
    private var now = 1_000_000_000L
    private val cache = OfflineCache(storage, { now }, maxAgeMillis = 60_000, maxBytes = 2_000)

    private val anna = CacheScope("ru|u-1", "acme")
    private val annaOther = CacheScope("ru|u-1", "companyapp")
    private val boris = CacheScope("ru|u-2", "acme")
    private val payload = Payload(listOf("a", "b"))

    private fun save(scope: CacheScope, value: Payload = payload, at: Long = now, slot: CacheSlot = CacheSlot.SERVICES): Boolean = runBlocking {
        cache.enter(scope)
        cache.saveNow(cache.ticket()!!, slot, Payload.serializer(), value, at)
    }

    private fun load(slot: CacheSlot = CacheSlot.SERVICES): Cached<Payload>? = runBlocking {
        cache.load(cache.ticket() ?: return@runBlocking null, slot, Payload.serializer())
    }

    @Test
    fun nothingIsCurrentBeforeACompanyIsEntered() {
        assertNull(cache.ticket())
        runBlocking { cache.adopt("ru|u-1") }
        assertNull(cache.ticket()) // a session start alone names no company
    }

    @Test
    fun aSavedListComesBackWithItsTimeAfterARestart() = runBlocking {
        assertTrue(save(anna, at = now - 5_000))
        // A new process: a new cache over the same storage, the same account and company.
        val again = OfflineCache(storage, { now }, maxAgeMillis = 60_000, maxBytes = 2_000)
        again.adopt("ru|u-1")
        again.enter(anna)
        val back = again.load(again.ticket()!!, CacheSlot.SERVICES, Payload.serializer())
        assertEquals(Cached(payload, now - 5_000), back)
    }

    @Test
    fun anotherCompanyOfTheSameAccountNeverSeesItAndEnteringItDeletesIt() = runBlocking {
        save(anna)
        cache.enter(annaOther)
        assertNull(load())
        assertTrue(storage.files.isEmpty())
    }

    @Test
    fun anotherAccountNeverSeesItAndItsSessionStartDeletesIt() = runBlocking {
        save(anna)
        cache.adopt("ru|u-2")
        assertTrue(storage.files.isEmpty())
        cache.enter(boris)
        assertNull(load())
    }

    @Test
    fun theSameAccountKeepsItsListsAcrossASessionStart() = runBlocking {
        save(anna)
        cache.adopt("ru|u-1") // a restart of the same session
        assertEquals(1, storage.files.size)
        cache.enter(anna)
        assertNotNull(load())
    }

    @Test
    fun theRegionIsPartOfTheAccount() = runBlocking {
        save(anna)
        cache.adopt("eu|u-1") // the same user id in another region is another account
        assertTrue(storage.files.isEmpty())
    }

    @Test
    fun wipeDeletesEverySlotAndVoidsEveryTicket() = runBlocking {
        save(anna, slot = CacheSlot.SERVICES)
        save(anna, slot = CacheSlot.INCIDENTS_OPEN)
        val ticket = cache.ticket()!!
        cache.wipe()
        assertTrue(storage.files.isEmpty())
        assertNull(cache.ticket())
        // A load that started before the sign-out answers late: refused, also after the same scope is entered again.
        assertFalse(cache.saveNow(ticket, CacheSlot.SERVICES, Payload.serializer(), payload, now))
        cache.enter(anna)
        assertFalse(cache.saveNow(ticket, CacheSlot.SERVICES, Payload.serializer(), payload, now))
        assertNull(cache.load(ticket, CacheSlot.SERVICES, Payload.serializer()))
        assertTrue(storage.files.isEmpty())
    }

    @Test
    fun aTicketOfTheOldCompanyIsRefusedAfterASwitch() = runBlocking {
        cache.enter(anna)
        val old = cache.ticket()!!
        cache.enter(annaOther)
        assertFalse(cache.saveNow(old, CacheSlot.SERVICES, Payload.serializer(), payload, now))
        assertTrue(storage.files.isEmpty())
    }

    @Test
    fun enteringTheSameScopeAgainKeepsTicketsValid() = runBlocking {
        cache.enter(anna)
        val ticket = cache.ticket()!!
        cache.enter(anna) // a re-read of the companies confirming the same one
        assertTrue(cache.saveNow(ticket, CacheSlot.SERVICES, Payload.serializer(), payload, now))
    }

    @Test
    fun exactlyAtTheAgeCapItIsShownOneMillisecondLaterItIsDeleted() {
        save(anna, at = now - 60_000)
        assertNotNull(load())
        now += 1
        assertNull(load())
        assertTrue(storage.files.isEmpty())
    }

    @Test
    fun aListSavedInTheFutureIsNotTrusted() {
        save(anna, at = now + OfflineCache.MAX_FUTURE_SKEW_MILLIS)
        assertNotNull(load()) // exactly at the allowed skew
        save(anna, at = now + OfflineCache.MAX_FUTURE_SKEW_MILLIS + 1)
        assertNull(load())
        assertTrue(storage.files.isEmpty())
    }

    @Test
    fun aSlotSavedInTheFutureNeverBlocksTheNextSave() {
        // Saved while the phone's clock ran ahead; the clock is now back to normal.
        assertTrue(save(anna, Payload(listOf("ahead")), at = now + OfflineCache.MAX_FUTURE_SKEW_MILLIS + 1))
        assertTrue(save(anna, Payload(listOf("now")), at = now))
        assertEquals(Cached(Payload(listOf("now")), now), load())
        // Within the allowed skew a stored slot is trusted and an older answer is still refused.
        assertTrue(save(anna, Payload(listOf("skew")), at = now + OfflineCache.MAX_FUTURE_SKEW_MILLIS))
        assertFalse(save(anna, Payload(listOf("older")), at = now))
    }

    @Test
    fun anOlderAnswerNeverReplacesANewerOne() {
        assertTrue(save(anna, Payload(listOf("new")), at = now))
        assertFalse(save(anna, Payload(listOf("old")), at = now - 1))
        assertEquals(listOf("new"), load()?.value?.items)
        assertTrue(save(anna, Payload(listOf("same time")), at = now)) // an equal time is not older
        assertEquals(listOf("same time"), load()?.value?.items)
    }

    @Test
    fun aListOverTheSizeCapIsNotWrittenAndTheOlderOneGoes() {
        assertTrue(save(anna, Payload(listOf("small")), at = now - 10))
        val big = Payload(List(400) { "item-$it" })
        assertFalse(save(anna, big, at = now))
        assertNull(load()) // the older list would be staler than what the server just said
        assertTrue(storage.files.isEmpty())
    }

    @Test
    fun exactlyAtTheSizeCapItIsWritten() = runBlocking {
        cache.enter(anna)
        val ticket = cache.ticket()!!
        // The stored form of a payload with one empty string; every character added to it adds one byte.
        val base = Payload(listOf(""))
        val probeStorage = MemoryOfflineStorage()
        val sizer = OfflineCache(probeStorage, { now }, maxBytes = Int.MAX_VALUE)
        sizer.enter(anna)
        sizer.saveNow(sizer.ticket()!!, CacheSlot.SERVICES, Payload.serializer(), base, now)
        val overhead = probeStorage.files.values.single().toByteArray(Charsets.UTF_8).size
        val exact = Payload(listOf("x".repeat(2_000 - overhead)))
        assertTrue(cache.saveNow(ticket, CacheSlot.SERVICES, Payload.serializer(), exact, now))
        assertEquals(2_000, storage.files.values.single().toByteArray(Charsets.UTF_8).size)
        val over = Payload(listOf("x".repeat(2_001 - overhead)))
        assertFalse(cache.saveNow(ticket, CacheSlot.SERVICES, Payload.serializer(), over, now + 1))
    }

    @Test
    fun aDamagedSlotIsAbsentAndDeleted() {
        save(anna)
        storage.files[CacheSlot.SERVICES.fileName] = "{not json"
        assertNull(load())
        assertTrue(storage.files.isEmpty())
    }

    @Test
    fun aSlotOfAnotherFormatVersionIsAbsent() {
        save(anna)
        val text = storage.files.values.single().replace("\"v\":1", "\"v\":2")
        storage.files[CacheSlot.SERVICES.fileName] = text
        assertNull(load())
        assertTrue(storage.files.isEmpty())
    }

    @Test
    fun aSlotWhoseDataDoesNotFitTheTypeIsAbsentAndDeleted() {
        save(anna)
        val text = storage.files.values.single().replace("[\"a\",\"b\"]", "42")
        storage.files[CacheSlot.SERVICES.fileName] = text
        assertNull(load())
        assertTrue(storage.files.isEmpty())
    }

    @Test
    fun aSlotThatNamesAnotherScopeIsNeverShown() {
        save(anna)
        // A file edited (or left by a bug) to name another company while this one is current.
        storage.files[CacheSlot.SERVICES.fileName] = storage.files.values.single().replace("\"org\":\"acme\"", "\"org\":\"companyapp\"")
        assertNull(load())
        assertTrue(storage.files.isEmpty())
    }

    @Test
    fun aFailedWriteLeavesNothingOlderBehind() {
        save(anna, at = now - 10)
        storage.failWrite = true
        assertFalse(save(anna, at = now))
        storage.failWrite = false
        assertNull(load())
    }

    @Test
    fun aFileThatCannotBeDeletedIsOverwrittenWithNothingReadable() = runBlocking {
        save(anna)
        storage.failDelete = true
        cache.wipe()
        assertEquals("", storage.files[CacheSlot.SERVICES.fileName])
        cache.enter(anna)
        assertNull(load())
    }

    @Test
    fun withoutACurrentCompanyNothingIsSaved() = runBlocking {
        cache.save(null, CacheSlot.SERVICES, Payload.serializer(), payload, now) // the fire-and-forget form ignores a missing ticket
        assertTrue(storage.files.isEmpty())
    }

    @Test
    fun theDisabledCacheKeepsNothing() = runBlocking {
        val off = OfflineCache.disabled()
        off.enter(anna)
        assertTrue(off.saveNow(off.ticket()!!, CacheSlot.SERVICES, Payload.serializer(), payload, now))
        assertNull(off.load(off.ticket()!!, CacheSlot.SERVICES, Payload.serializer()))
    }

    @Test
    fun theFileStorageRoundTripsAndDeletes() = runBlocking {
        val dir = File(tmp.root, "offline")
        val files = FileOfflineStorage(dir)
        assertNull(files.read("services", 100))
        files.write("services", "hello")
        assertEquals("hello", files.read("services", 100))
        assertEquals(listOf("services.json"), dir.list()!!.toList()) // no temp file left
        files.delete("services")
        assertNull(files.read("services", 100))
        files.delete("services") // deleting what is gone is fine
    }

    @Test
    fun theFileStorageNeverReadsAnOversizedFile() = runBlocking {
        val files = FileOfflineStorage(tmp.root)
        files.write("services", "x".repeat(101))
        assertNull(files.read("services", 100))
        assertEquals("x".repeat(101), files.read("services", 101))
    }

    @Test(expected = IllegalArgumentException::class)
    fun theFileStorageRefusesANameThatIsNotASlot() {
        runBlocking { FileOfflineStorage(tmp.root).write("../escape", "x") }
    }

    @Test
    fun theFileStorageBehindTheCacheSurvivesANewInstance() = runBlocking {
        val dir = File(tmp.root, "offline")
        val first = OfflineCache(FileOfflineStorage(dir), { now })
        first.enter(anna)
        first.saveNow(first.ticket()!!, CacheSlot.ONCALL, Payload.serializer(), payload, now)
        val second = OfflineCache(FileOfflineStorage(dir), { now })
        second.adopt("ru|u-1")
        second.enter(anna)
        assertEquals(payload, second.load(second.ticket()!!, CacheSlot.ONCALL, Payload.serializer())?.value)
        second.wipe()
        assertTrue(dir.list()!!.isEmpty())
    }
}
