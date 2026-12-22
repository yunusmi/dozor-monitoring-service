package dev.dozor.incidents

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.offline.CacheScope
import dev.dozor.core.offline.CacheSlot
import dev.dozor.core.offline.MemoryOfflineStorage
import dev.dozor.core.offline.OfflineCache
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The D3 list as it is kept offline: what is kept, what is dropped, the bounds. */
class IncidentsCacheTest {
    private fun incident(id: String, ackedBy: String? = null, status: IncidentStatus = IncidentStatus.TRIGGERED) = Incident(
        id = id,
        number = 42,
        severity = Severity.CRITICAL,
        status = status,
        title = "Payments API: 5xx",
        startedAtMillis = 1_000L,
        ackedAtMillis = if (ackedBy != null) 2_000L else null,
        ackedBy = ackedBy,
        resolvedAtMillis = null,
        escalated = true,
        escalateAtMillis = 3_000L,
        escalationLevel = 2,
        manual = true,
        hasPostmortem = false,
    )

    @Test
    fun aRowComesBackExactlyAsItWasShown() {
        val rows = listOf(incident("i-1", ackedBy = "u-2", status = IncidentStatus.ACKNOWLEDGED), incident("i-2"))
        val restored = IncidentsCache.restore(IncidentsCache.snapshotOf(rows, mapOf("u-2" to "Аня К.")))
        assertEquals(rows, restored.items)
        assertEquals(mapOf("u-2" to "Аня К."), restored.names)
    }

    @Test
    fun throughTheCacheFileTheRowsSurviveARestart() = runBlocking {
        val storage = MemoryOfflineStorage()
        val scope = CacheScope("ru|u-1", "acme")
        val first = OfflineCache(storage, { 10_000L })
        first.enter(scope)
        val rows = listOf(incident("i-1"))
        first.saveNow(first.ticket()!!, CacheSlot.INCIDENTS_OPEN, IncidentsSnapshot.serializer(), IncidentsCache.snapshotOf(rows, emptyMap()), 9_000L)
        val second = OfflineCache(storage, { 10_000L })
        second.adopt("ru|u-1")
        second.enter(scope)
        val back = second.load(second.ticket()!!, CacheSlot.INCIDENTS_OPEN, IncidentsSnapshot.serializer())!!
        assertEquals(rows, IncidentsCache.restore(back.value).items)
        assertEquals(9_000L, back.savedAtMillis)
        // Another chip has its own slot.
        assertEquals(null, second.load(second.ticket()!!, CacheSlot.INCIDENTS_MINE, IncidentsSnapshot.serializer()))
    }

    @Test
    fun onlyTheNamesOfPeopleWhoTookAnIncidentOfTheListAreKept() {
        val rows = listOf(incident("i-1", ackedBy = "u-2", status = IncidentStatus.ACKNOWLEDGED))
        val directory = mapOf("u-2" to "Аня К.", "u-3" to "Борис", "u-4" to "Вера")
        assertEquals(mapOf("u-2" to "Аня К."), IncidentsCache.snapshotOf(rows, directory).names)
    }

    @Test
    fun aRowWithAnIdThatIsNotAPlainIdIsDroppedBothWays() {
        val snapshot = IncidentsCache.snapshotOf(listOf(incident("i-1"), incident("../x"), incident("")), emptyMap())
        assertEquals(listOf("i-1"), snapshot.items.map { it.id })
        val edited = snapshot.copy(items = snapshot.items + snapshot.items.first().copy(id = "a/b"))
        assertEquals(listOf("i-1"), IncidentsCache.restore(edited).items.map { it.id })
    }

    @Test
    fun repeatsAreDroppedAndTheListIsCutAtTheBound() {
        val many = (1..IncidentsCache.MAX_ITEMS + 1).map { incident("i-$it") }
        assertEquals(IncidentsCache.MAX_ITEMS, IncidentsCache.snapshotOf(many, emptyMap()).items.size)
        val exactly = many.take(IncidentsCache.MAX_ITEMS)
        assertEquals(exactly, IncidentsCache.restore(IncidentsCache.snapshotOf(exactly, emptyMap())).items)
        val twice = IncidentsSnapshot(items = IncidentsCache.snapshotOf(exactly, emptyMap()).items + IncidentsCache.snapshotOf(listOf(incident("i-1")), emptyMap()).items)
        assertEquals(IncidentsCache.MAX_ITEMS, IncidentsCache.restore(twice).items.size)
    }

    @Test
    fun unknownValuesReadAsTheApiMappingReadsThem() {
        val odd = CachedIncident(id = "i-9", severity = "fatal", status = "paused", escalationLevel = -3)
        val back = IncidentsCache.restore(IncidentsSnapshot(listOf(odd))).items.single()
        assertEquals(Severity.CRITICAL, back.severity) // never understate
        assertEquals(IncidentStatus.TRIGGERED, back.status) // stays visible as open
        assertEquals(0, back.escalationLevel)
    }

    @Test
    fun aBlankOrOverlongNameIsNotKept() {
        val rows = listOf(incident("i-1", ackedBy = "u-2", status = IncidentStatus.ACKNOWLEDGED), incident("i-3", ackedBy = "u-3"))
        val names = IncidentsCache.snapshotOf(rows, mapOf("u-2" to " ", "u-3" to "x".repeat(500))).names
        assertFalse(names.containsKey("u-2"))
        assertEquals(200, names["u-3"]?.length)
    }

    @Test
    fun withoutAConnectionTheRowOfTheListStandsInForTheIncidentMarkedPartial() {
        val row = incident("i-1")
        val next = IncidentDetailFallback.afterFailure(IncidentDetailState(), IncidentPlaceholder(row, 7_000L), ApiErrorCode.NETWORK)
        assertEquals(row, next.detail?.incident)
        assertEquals(emptyList<TimelineEntry>(), next.detail?.timeline)
        assertTrue(next.partial)
        assertEquals(7_000L, next.dataAtMillis)
        assertEquals(ApiErrorCode.NETWORK, next.error)
        assertFalse(next.loading)
        // Its actions are the ones of the row's state; they go through IncidentsRepository.perform like any other (sent or queued).
        assertEquals(IncidentRules.available(row), IncidentRules.available(next.detail!!.incident))
    }

    @Test
    fun anAnswerOfTheServerIsShownAsItIsNeverReplacedByTheRow() {
        val stand = IncidentPlaceholder(incident("i-1"), 7_000L)
        for (code in listOf(ApiErrorCode.NOT_FOUND, ApiErrorCode.FORBIDDEN, ApiErrorCode.INTERNAL)) {
            val next = IncidentDetailFallback.afterFailure(IncidentDetailState(), stand, code)
            assertNull(next.detail)
            assertEquals(code, next.error)
            assertFalse(next.partial)
        }
    }

    @Test
    fun anIncidentAlreadyOnScreenIsNeverReplacedByTheRow() {
        val fresh = IncidentDetail(incident("i-1", ackedBy = "u-1", status = IncidentStatus.ACKNOWLEDGED), emptyList(), 3)
        val shown = IncidentDetailState(detail = fresh, loading = false, dataAtMillis = 9_000L)
        val next = IncidentDetailFallback.afterFailure(shown, IncidentPlaceholder(incident("i-1"), 7_000L), ApiErrorCode.NETWORK)
        assertEquals(fresh, next.detail)
        assertEquals(9_000L, next.dataAtMillis)
        assertFalse(next.partial)
        assertEquals(ApiErrorCode.NETWORK, next.error)
    }

    @Test
    fun withoutARowTheFailureIsShown() {
        val next = IncidentDetailFallback.afterFailure(IncidentDetailState(), null, ApiErrorCode.TIMEOUT)
        assertNull(next.detail)
        assertEquals(ApiErrorCode.TIMEOUT, next.error)
    }

    @Test
    fun eachChipHasItsOwnSlot() {
        assertEquals(3, IncidentFilter.entries.map { IncidentsCache.slotOf(it) }.toSet().size)
        assertTrue(IncidentFilter.entries.all { IncidentsCache.slotOf(it).fileName.startsWith("incidents_") })
    }
}
