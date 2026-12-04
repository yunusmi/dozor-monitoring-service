package dev.dozor.widgets

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WidgetStoreTest {
    private class MemoryPrefs : WidgetPrefs {
        val map = HashMap<String, String>()
        override fun get(key: String) = map[key]
        override fun put(key: String, value: String?) {
            if (value == null) map.remove(key) else map[key] = value
        }
        override fun clear() = map.clear()
    }

    private val prefs = MemoryPrefs()
    private var changes = 0

    // Unconfined: a launched write runs to its end on the calling thread (the mutex is never contended in these tests).
    private val store = WidgetStore(prefs, { changes += 1 }, CoroutineScope(SupervisorJob() + Dispatchers.Unconfined))

    private fun services(at: Long, ok: Int = 15) = ServicesWidgetData("production", ok, 16, listOf(true, false), at)

    @Test
    fun nothingIsStoredBeforeASessionStarts() {
        store.publishServices("u-1", services(1))
        assertNull(WidgetStore.read(prefs).services)
        assertEquals(0, changes)
    }

    @Test
    fun dataIsStoredForTheOwnerAndReadBack() = runBlocking {
        store.started("ru", "u-1")
        store.publishServices("u-1", services(5))
        store.publishIncident("u-1", IncidentWidgetData(147, "gateway", true, 1L, 2, 1, 5))
        store.publishOnCall("u-1", OnCallWidgetData(false, 99L, "Europe/Moscow", 5))
        val s = WidgetStore.read(prefs)
        assertEquals("u-1", s.owner)
        assertEquals(15, s.services?.ok)
        assertEquals(147, s.incident?.number)
        assertEquals(1, s.incident?.untakenCount)
        assertEquals("Europe/Moscow", s.onCall?.zoneId)
        assertTrue(changes >= 3)
    }

    @Test
    fun signOutWipesEverythingAndALateWriteDoesNotBringItBack() = runBlocking {
        store.started("ru", "u-1")
        store.publishServices("u-1", services(5))
        store.ended()
        assertNull(WidgetStore.read(prefs).owner)
        assertNull(WidgetStore.read(prefs).services)
        store.publishServices("u-1", services(6)) // an answer that was in flight when the user signed out
        assertNull(WidgetStore.read(prefs).services)
        assertFalse(WidgetLogic.signedIn(WidgetStore.read(prefs)))
    }

    @Test
    fun anotherAccountNeverSeesTheFirstOnesData() = runBlocking {
        store.started("ru", "u-1")
        store.publishServices("u-1", services(5))
        store.started("ru", "u-2")
        assertNull(WidgetStore.read(prefs).services)
        store.publishServices("u-1", services(7)) // the old account's late answer
        assertNull(WidgetStore.read(prefs).services)
        store.publishServices("u-2", services(8))
        assertEquals(8L, WidgetStore.read(prefs).services?.updatedAtMillis)
    }

    @Test
    fun restartingTheSameSessionKeepsItsData() = runBlocking {
        store.started("ru", "u-1")
        store.publishServices("u-1", services(5))
        store.started("ru", "u-1")
        assertNotNull(WidgetStore.read(prefs).services)
    }

    @Test
    fun anOlderAnswerNeverReplacesANewerOne() = runBlocking {
        store.started("ru", "u-1")
        store.publishServices("u-1", services(10, ok = 10))
        store.publishServices("u-1", services(5, ok = 1))
        assertEquals(10, WidgetStore.read(prefs).services?.ok)
        store.publishServices("u-1", services(11, ok = 11))
        assertEquals(11, WidgetStore.read(prefs).services?.ok)
    }

    @Test
    fun publishingNothingRemovesThePart() = runBlocking {
        store.started("ru", "u-1")
        store.publishIncident("u-1", IncidentWidgetData(1, "t", false, null, 1, 1, 5))
        store.publishIncident("u-1", null)
        assertNull(WidgetStore.read(prefs).incident)
    }

    @Test
    fun aDamagedValueCountsAsNoValue() = runBlocking {
        store.started("ru", "u-1")
        prefs.put(WidgetStore.KEY_SERVICES, "{not json")
        prefs.put(WidgetStore.KEY_ONCALL, """{"onCallNow":true}""") // a required field is missing
        val s = WidgetStore.read(prefs)
        assertNull(s.services)
        assertNull(s.onCall)
    }

    @Test
    fun anIncidentStoredBeforeTheUntakenCountExistedStillReads() = runBlocking {
        store.started("ru", "u-1")
        prefs.put(WidgetStore.KEY_INCIDENT, """{"number":7,"title":"x","critical":true,"startedAtMillis":null,"openCount":2,"updatedAtMillis":1,"newer":1}""")
        val i = WidgetStore.read(prefs).incident
        assertEquals(7, i?.number)
        assertEquals(0, i?.untakenCount)
    }

    @Test
    fun theOnCallTileDecidesFromTheClockAtRenderTime() {
        val now = 1_000L
        assertEquals(OnCallView.Stale, WidgetLogic.onCallView(null, now))
        assertEquals(OnCallView.NoShift, WidgetLogic.onCallView(OnCallWidgetData(false, null, "UTC", 1), now))
        assertEquals(OnCallView.Next(2_000), WidgetLogic.onCallView(OnCallWidgetData(false, 2_000, "UTC", 1), now))
        assertEquals(OnCallView.Now(2_000), WidgetLogic.onCallView(OnCallWidgetData(true, 2_000, "UTC", 1), now))
        assertEquals(OnCallView.Stale, WidgetLogic.onCallView(OnCallWidgetData(true, 500, "UTC", 1), now)) // the shift already ended
        assertEquals(OnCallView.Stale, WidgetLogic.onCallView(OnCallWidgetData(false, 1_000, "UTC", 1), now))
    }

    @Test
    fun relativeTimesRoundLikeTheMockupAndNeverSayInNow() {
        val min = 60_000L
        val h = 60 * min
        val d = 24 * h
        assertEquals(Rel(RelUnit.SOON, 0), WidgetLogic.relative(30_000))
        assertEquals(Rel(RelUnit.MINUTES, 1), WidgetLogic.relative(min))
        assertEquals(Rel(RelUnit.MINUTES, 41), WidgetLogic.relative(40 * min + 1))
        assertEquals(Rel(RelUnit.HOURS, 2), WidgetLogic.relative(90 * min))
        assertEquals(Rel(RelUnit.HOURS, 5), WidgetLogic.relative(5 * h + 20 * min))
        assertEquals(Rel(RelUnit.DAYS, 2), WidgetLogic.relative(2 * d - 3 * h))
        assertEquals(Rel(RelUnit.DAYS, 2), WidgetLogic.relative(2 * d + 5 * h))
        assertEquals(Rel(RelUnit.DAYS, 7), WidgetLogic.relative(7 * d))
    }
}
