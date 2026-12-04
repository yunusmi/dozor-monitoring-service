package dev.dozor.oncall

import dev.dozor.core.api.ApiJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OnCallMappingTest {
    private fun timeline(json: String) = ApiJson.instance.decodeFromString(ApiTimeline.serializer(), json)

    @Test
    fun aTimelineIsReadWithUnknownKeysAndValues() {
        val t = timeline(
            """{"layers":[{"layer_id":"l1","kind":"primary","extra":1,"segments":[
              {"user_id":"u-1","starts_at":"2026-12-04T07:00:00Z","ends_at":"2026-12-11T07:00:00+00:00","source":"layer","future":true},
              {"user_id":null,"nobody":"all_on_vacation","starts_at":"2026-12-11T07:00:00Z","ends_at":"2026-12-18T07:00:00Z","source":"override"},
              {"user_id":null,"nobody":"something_new","starts_at":"2026-12-18T07:00:00Z","ends_at":"2026-12-19T07:00:00Z"}]},
              {"layer_id":"l2","kind":"third","segments":[{"user_id":"u-2","starts_at":"2026-12-04T07:00:00Z","ends_at":"2026-12-05T07:00:00Z"}]}]}""",
        )
        val shifts = t.toShifts()
        assertEquals(4, shifts.size)
        assertEquals(NobodyReason.ALL_ON_VACATION, shifts.first { it.startMillis > 0 && it.userId == null && it.source == SegmentSource.OVERRIDE }.nobody)
        assertEquals(NobodyReason.UNKNOWN, shifts.first { it.nobody == NobodyReason.UNKNOWN }.nobody)
        assertEquals(LayerKind.SECONDARY, shifts.first { it.userId == "u-2" }.layer) // an unknown layer never replaces the primary
    }

    @Test
    fun segmentsWithUnreadableOrReversedTimesAreDroppedNotFatal() {
        val t = timeline(
            """{"layers":[{"segments":[
              {"user_id":"u-1","starts_at":"yesterday","ends_at":"2026-12-11T07:00:00Z"},
              {"user_id":"u-1","starts_at":"2026-12-11T07:00:00Z"},
              {"user_id":"u-1","starts_at":"2026-12-11T07:00:00Z","ends_at":"2026-12-10T07:00:00Z"},
              {"user_id":"u-1","starts_at":"2026-12-10T07:00:00Z","ends_at":"2026-12-11T07:00:00Z"}]}]}""",
        )
        assertEquals(1, t.toShifts().size)
    }

    @Test
    fun anEmptyOrMissingTimelineIsNoShifts() {
        assertTrue(timeline("{}").toShifts().isEmpty())
        assertTrue(timeline("""{"layers":[]}""").toShifts().isEmpty())
    }

    @Test
    fun shiftsComeSortedByStart() {
        val t = timeline(
            """{"layers":[{"kind":"primary","segments":[
              {"user_id":"b","starts_at":"2026-12-11T07:00:00Z","ends_at":"2026-12-18T07:00:00Z"},
              {"user_id":"a","starts_at":"2026-12-04T07:00:00Z","ends_at":"2026-12-11T07:00:00Z"}]}]}""",
        )
        assertEquals(listOf("a", "b"), t.toShifts().map { it.userId })
    }

    @Test
    fun aScheduleKeepsItsZoneHandoverAndEveryMemberOnce() {
        val s = ApiJson.instance.decodeFromString(
            ApiSchedule.serializer(),
            """{"id":"s1","name":"Backend","team":"","timezone":"Europe/Berlin","anchor_date":"2026-01-02","handoff_dow":5,"handoff_time":"10:00",
              "layers":[{"id":"l1","kind":"primary","rotation_days":7,"members":["a","b"],"offset_days":0},
                        {"id":"l2","kind":"secondary","rotation_days":7,"members":["b","c"],"offset_days":0}]}""",
        ).toDomain()
        assertEquals("Europe/Berlin", s.zoneId)
        assertEquals(5, s.handoffDow)
        assertNull(s.team)
        assertEquals(listOf("a", "b", "c"), s.memberIds)
    }

    @Test
    fun aScheduleWithOnlyAnIdStillReads() {
        val s = ApiJson.instance.decodeFromString(ApiSchedule.serializer(), """{"id":"s1"}""").toDomain()
        assertEquals("s1", s.name)
        assertEquals("UTC", s.zoneId)
        assertTrue(s.memberIds.isEmpty())
    }
}
