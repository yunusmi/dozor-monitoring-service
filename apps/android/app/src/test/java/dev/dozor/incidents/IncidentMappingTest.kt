package dev.dozor.incidents

import dev.dozor.core.FakeTransport
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiJson
import dev.dozor.core.api.ApiPaths
import dev.dozor.core.api.Region
import dev.dozor.core.reply
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** The wire to the app's types, and the app's actions to the wire (paths, bodies, the `source`, the idempotency key). */
class IncidentMappingTest {
    private val incidentJson = """
        {"id":"11111111-1111-4111-8111-111111111111","number":147,"env_id":"e","root_check_id":null,"root_service_id":null,
         "severity":"critical","status":"triggered","title":"gateway 503","started_at":"2026-12-03T10:00:00Z",
         "acked_at":null,"acked_by":null,"resolved_at":null,"escalated":false,"last_notified_at":null,"policy_id":null,
         "escalate_at":"2026-12-03T10:04:12+00:00","escalation_level":2,"manual":true,"has_postmortem":true,
         "ai_summary":null,"future_field":1}
    """.trimIndent()

    private fun source(t: FakeTransport) =
        HttpIncidentsSource(ApiClient(config = { ApiConfig.forRegion(Region.EU) }, transport = t, accessToken = { "tok" }))

    // ---- reading ----

    @Test
    fun anIncidentIsMappedAndUnknownFieldsAreIgnored() {
        val api = ApiJson.instance.decodeFromString(ApiIncident.serializer(), incidentJson)
        val i = api.toDomain()
        assertEquals(147, i.number)
        assertEquals(Severity.CRITICAL, i.severity)
        assertEquals(IncidentStatus.TRIGGERED, i.status)
        assertEquals(Iso.parseMillis("2026-12-03T10:00:00Z"), i.startedAtMillis)
        assertEquals(252_000L, i.escalateAtMillis!! - i.startedAtMillis!!)
        assertTrue(i.isOpen)
        assertEquals(2, i.escalationLevel)
        assertTrue(i.manual)
        assertTrue(i.hasPostmortem)
    }

    @Test
    fun anIncidentWithoutTheNewFieldsGetsDefaults() {
        val old = incidentJson
            .replace("\"escalation_level\":2,", "").replace("\"manual\":true,", "").replace("\"has_postmortem\":true,", "")
        val i = ApiJson.instance.decodeFromString(ApiIncident.serializer(), old).toDomain()
        assertEquals(0, i.escalationLevel)
        assertFalse(i.manual)
        assertFalse(i.hasPostmortem)
    }

    @Test
    fun escalateWithALevelSendsExpectLevel() = runBlocking {
        val t = FakeTransport { reply(200, incidentJson) }
        source(t).send(action("k-e", "inc-9", IncidentAction.ESCALATE, expectLevel = 2))
        assertEquals("""{"expect_level":2}""", t.requests.single().body)
    }

    @Test
    fun unknownStatusAndSeverityFromANewerServerAreSafe() {
        assertEquals(IncidentStatus.TRIGGERED, IncidentStatus.fromWire("paused"))
        assertEquals(IncidentStatus.TRIGGERED, IncidentStatus.fromWire(null))
        assertEquals(Severity.CRITICAL, Severity.fromWire("catastrophic"))
        assertEquals(IncidentStatus.ACKNOWLEDGED, IncidentStatus.fromWire("acknowledged"))
        assertEquals(IncidentStatus.RESOLVED, IncidentStatus.fromWire("resolved"))
        assertEquals(Severity.WARNING, Severity.fromWire("warning"))
    }

    @Test
    fun timestampsWithOffsetsAndBadValues() {
        assertEquals(Iso.parseMillis("2026-12-03T13:00:00+03:00"), Iso.parseMillis("2026-12-03T10:00:00Z"))
        assertEquals(1_000L, Iso.parseMillis("1970-01-01T00:00:01.000Z"))
        assertNull(Iso.parseMillis("yesterday"))
        assertNull(Iso.parseMillis(""))
        assertNull(Iso.parseMillis(null))
    }

    @Test
    fun aDetailKeepsTheTimelineAndNoteText() {
        val json = incidentJson.dropLast(1) + """,
            "events":[{"id":"e1","at":"2026-12-03T10:00:00Z","type":"opened","actor_id":null,"data":{}},
                      {"id":"e2","at":"2026-12-03T10:05:00Z","type":"note","actor_id":"u-1","data":{"text":"restarted the pod"}},
                      {"id":"e3","at":"2026-12-03T10:06:00Z","type":"from_the_future","actor_id":null,"data":null}],
            "events_next_cursor":null,
            "alerts":[{"check_id":"c","first_at":"2026-12-03T10:00:00Z","last_at":"2026-12-03T10:03:00Z","count":3}]}"""
        val d = ApiJson.instance.decodeFromString(ApiIncidentDetail.serializer(), json).toDomain()
        assertEquals(listOf(TimelineKind.OPENED, TimelineKind.NOTE, TimelineKind.OTHER), d.timeline.map { it.kind })
        assertEquals("restarted the pod", d.timeline[1].noteText)
        assertNull(d.timeline[0].noteText)
        assertEquals(3, d.alertCount)
        assertEquals(147, d.incident.number)
        assertEquals(2, d.incident.escalationLevel)
        assertTrue(d.incident.manual)
        assertTrue(d.incident.hasPostmortem)
    }

    @Test
    fun anOldQueuedActionWithoutExpectLevelStillDecodes() {
        val old = """{"key":"k","incidentId":"i","kind":"ESCALATE","createdAtMillis":5}"""
        val json = kotlinx.serialization.json.Json { ignoreUnknownKeys = true; encodeDefaults = true }
        val a = json.decodeFromString(dev.dozor.incidents.queue.QueuedAction.serializer(), old)
        assertNull(a.expectLevel)
        assertEquals(0, a.attempts)
    }

    @Test
    fun theTimelineKindsOfTheContractAreAllMapped() {
        val wire = listOf("opened", "notified", "acked", "escalated", "note", "status_page", "resolved", "grouped")
        assertEquals(wire.size, wire.map { timelineKindOf(it) }.toSet().size)
        assertFalse(wire.any { timelineKindOf(it) == TimelineKind.OTHER })
    }

    // ---- sources: what the action says ----

    @Test
    fun theActionSourceIsAndroid() {
        assertEquals("android", ActionSource.ANDROID.wire)
        assertEquals(listOf("web", "ios", "android", "telegram"), ActionSource.entries.map { it.wire })
    }

    @Test
    fun ackPostsTheAndroidSourceWithTheActionsKey() = runBlocking {
        val t = FakeTransport { reply(200, incidentJson) }
        source(t).send(action("key-1", "inc-9", IncidentAction.ACK))
        val r = t.requests.single()
        assertEquals("POST", r.method)
        assertEquals("https://app.dozor.run/api/v1/incidents/inc-9/ack", r.url)
        assertEquals("""{"source":"android"}""", r.body)
        assertEquals("key-1", r.headers["Idempotency-Key"])
        assertEquals("Bearer tok", r.headers["Authorization"])
    }

    @Test
    fun escalateAndResolveHaveNoBody() = runBlocking {
        val t = FakeTransport { reply(200, incidentJson) }
        source(t).send(action("k-e", "inc-9", IncidentAction.ESCALATE))
        source(t).send(action("k-r", "inc-9", IncidentAction.RESOLVE))
        assertEquals(listOf("/escalate", "/resolve"), t.requests.map { it.url.substringAfter("inc-9") })
        assertTrue(t.requests.all { it.body == null })
        assertEquals(listOf("k-e", "k-r"), t.requests.map { it.headers["Idempotency-Key"] })
    }

    @Test
    fun snoozeAndNoteBodies() = runBlocking {
        val t = FakeTransport { reply(200, "{}") }
        source(t).send(action("k-s", "inc-9", IncidentAction.SNOOZE, minutes = 60))
        source(t).send(action("k-n", "inc-9", IncidentAction.NOTE, text = "done \"it\""))
        assertEquals("""{"minutes":60}""", t.requests[0].body)
        assertEquals("https://app.dozor.run/api/v1/incidents/inc-9/notes", t.requests[1].url)
        assertEquals("""{"text":"done \"it\""}""", t.requests[1].body)
    }

    @Test
    fun aTwoXxWithAGarbageBodyIsSuccessForEveryAction() = runBlocking {
        val t = FakeTransport { reply(200, "<html>proxy</html>") }
        for (a in listOf(
            action("a", kind = IncidentAction.ACK),
            action("b", kind = IncidentAction.ESCALATE),
            action("c", kind = IncidentAction.SNOOZE, minutes = 15),
            action("d", kind = IncidentAction.NOTE, text = "x"),
            action("e", kind = IncidentAction.RESOLVE),
        )) source(t).send(a)
        assertEquals(5, t.requests.size)
    }

    @Test
    fun aRefusalIsAnApiExceptionWithItsCode() {
        val t = FakeTransport { reply(409, """{"error":{"code":"invalid_state","message":"m"}}""") }
        try {
            runBlocking { source(t).send(action("k")) }
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.INVALID_STATE, e.code)
        }
    }

    @Test
    fun outOfRangeSnoozeAndEmptyNotesNeverReachTheNetwork() {
        val t = FakeTransport { reply(200, "{}") }
        for (a in listOf(
            action("a", kind = IncidentAction.SNOOZE, minutes = 0),
            action("b", kind = IncidentAction.SNOOZE, minutes = 1441),
            action("c", kind = IncidentAction.SNOOZE, minutes = null),
            action("d", kind = IncidentAction.NOTE, text = "  "),
            action("e", kind = IncidentAction.NOTE, text = "x".repeat(4001)),
        )) {
            try {
                runBlocking { source(t).send(a) }
                fail()
            } catch (e: ApiException) {
                assertEquals(ApiErrorCode.VALIDATION_FAILED, e.code)
            }
        }
        assertTrue(t.requests.isEmpty())
    }

    @Test
    fun theIncidentIdCannotEscapeThePath() {
        for (bad in listOf("../x", "a/b", "a?b", "", "a b", "x".repeat(65))) {
            try {
                ApiPaths.incident(bad)
                fail("accepted $bad")
            } catch (e: IllegalArgumentException) {
                // expected
            }
        }
        assertEquals("/api/v1/incidents/abc-1/ack", ApiPaths.incident("abc-1", "/ack"))
    }

    // ---- sources: lists ----

    @Test
    fun theOpenFilterMergesTriggeredAndAcknowledgedNewestFirst() = runBlocking {
        fun page(vararg items: String) = """{"items":[${items.joinToString(",")}],"next_cursor":null}"""
        fun inc(n: Int, status: String, at: String) =
            """{"id":"i$n","number":$n,"severity":"warning","status":"$status","title":"t$n","started_at":"$at","escalated":false}"""
        val t = FakeTransport { req ->
            when {
                req.url.contains("status=triggered") -> reply(200, page(inc(1, "triggered", "2026-12-03T08:00:00Z"), inc(3, "triggered", "2026-12-03T10:00:00Z")))
                req.url.contains("status=acknowledged") -> reply(200, page(inc(2, "acknowledged", "2026-12-03T09:00:00Z")))
                else -> reply(500)
            }
        }
        val result = source(t).list(IncidentFilter.OPEN, "u-1", null)
        assertEquals(listOf(3, 2, 1), result.items.map { it.number })
        assertNull(result.nextCursor)
        assertEquals(2, t.requests.size)
    }

    @Test
    fun theMineFilterAsksForTheAssigneeAndAllPagesWithTheCursor() = runBlocking {
        val t = FakeTransport { reply(200, """{"items":[],"next_cursor":"c2"}""") }
        val s = source(t)
        assertEquals("c2", s.list(IncidentFilter.MINE, "u-7", null).nextCursor)
        s.list(IncidentFilter.ALL, "u-7", "cur-1")
        assertTrue(t.requests[0].url.contains("assignee=u-7"))
        assertTrue(t.requests[1].url.contains("cursor=cur-1"))
        assertFalse(t.requests[1].url.contains("assignee"))
    }

    // ---- rules (Q-40) ----

    private fun incident(status: IncidentStatus) =
        Incident("i", 1, Severity.CRITICAL, status, "t", null, null, null, null, false, null)

    @Test
    fun aTakenIncidentCanStillBeEscalatedByHandButNotTakenAgain() {
        val acked = IncidentRules.available(incident(IncidentStatus.ACKNOWLEDGED))
        assertTrue(IncidentAction.ESCALATE in acked)
        assertFalse(IncidentAction.ACK in acked)
        assertTrue(IncidentAction.SNOOZE in acked)
        assertTrue(IncidentAction.RESOLVE in acked)
    }

    @Test
    fun aTriggeredIncidentOffersEverything() {
        assertEquals(IncidentAction.entries.toSet(), IncidentRules.available(incident(IncidentStatus.TRIGGERED)).toSet())
    }

    @Test
    fun aResolvedIncidentOnlyTakesNotes() {
        assertEquals(listOf(IncidentAction.NOTE), IncidentRules.available(incident(IncidentStatus.RESOLVED)))
    }

    @Test
    fun snoozeChoicesStayInsideTheContractRange() {
        assertTrue(IncidentRules.snoozeChoices.all { it in 1..1440 })
    }

    @Test
    fun theActionPathSegments() {
        assertEquals(
            listOf("ack", "escalate", "snooze", "notes", "resolve"),
            IncidentAction.entries.map { HttpIncidentsSource.pathOf(it) },
        )
    }
}
