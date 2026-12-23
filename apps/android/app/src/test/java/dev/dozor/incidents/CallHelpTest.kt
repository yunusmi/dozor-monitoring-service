package dev.dozor.incidents

import dev.dozor.core.FakeTransport
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiJson
import dev.dozor.core.api.HttpRequest
import dev.dozor.core.api.HttpResponse
import dev.dozor.core.api.Region
import dev.dozor.core.api.TransportException
import dev.dozor.core.company.CompanyRole
import dev.dozor.core.company.CompanyRoutes
import dev.dozor.core.company.EnvScope
import dev.dozor.core.reply
import dev.dozor.incidents.queue.FlushResult
import dev.dozor.incidents.queue.OfflineQueue
import dev.dozor.incidents.queue.QueueOwner
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** T-405: D4 "Позвать на помощь" = the existing escalate call with the level on screen, then a note saying who asked (Q-128). */
class CallHelpTest {
    private fun incident(status: IncidentStatus = IncidentStatus.TRIGGERED, env: String? = "E-1") =
        Incident("i-1", 1, Severity.CRITICAL, status, "t", 0L, null, null, null, false, null, envId = env)

    // ---- the right to call ----

    @Test
    fun permittedForEngineerAndAboveWhoReachTheIncidentsEnvironment() {
        for (role in listOf(CompanyRole.OWNER, CompanyRole.ADMIN, CompanyRole.ENGINEER)) {
            assertTrue(role.toString(), HelpRules.permitted(role, EnvScope.All, incident()))
            // a limited scope holds ids in lower case; the incident's id is compared the same way
            assertTrue(role.toString(), HelpRules.permitted(role, EnvScope.Only(setOf("e-1")), incident()))
            assertFalse(role.toString(), HelpRules.permitted(role, EnvScope.Only(setOf("e-2")), incident()))
            assertFalse(role.toString(), HelpRules.permitted(role, EnvScope.Only(emptySet()), incident()))
            assertFalse(role.toString(), HelpRules.permitted(role, EnvScope.Only(setOf("e-1")), incident(env = null)))
            assertFalse(role.toString(), HelpRules.permitted(role, EnvScope.Unknown, incident()))
        }
        assertFalse(HelpRules.permitted(CompanyRole.VIEWER, EnvScope.All, incident()))
        assertFalse(HelpRules.permitted(CompanyRole.UNKNOWN, EnvScope.All, incident()))
    }

    @Test
    fun offeredForAnOpenIncidentOnly() {
        assertTrue(HelpRules.offered(incident(IncidentStatus.TRIGGERED)))
        assertTrue(HelpRules.offered(incident(IncidentStatus.ACKNOWLEDGED)))
        assertFalse(HelpRules.offered(incident(IncidentStatus.RESOLVED)))
    }

    // ---- who asked ----

    @Test
    fun theRequesterIsTheNameElseTheEmail() {
        assertEquals("Аня К.", HelpRules.requester("  Аня К. ", "a@b.test"))
        assertEquals("a@b.test", HelpRules.requester("   ", "a@b.test"))
        assertEquals("a@b.test", HelpRules.requester(null, " a@b.test "))
        assertNull(HelpRules.requester(null, null))
        assertNull(HelpRules.requester(" \n ", "\u200b"))
    }

    @Test
    fun theRequesterIsOneCleanLine() {
        assertEquals("Аня К.", HelpRules.requester("Аня\r\n\t  К.", null))
        assertEquals("ab", HelpRules.requester("a\u0000\u0007\u200b\u202e\ufeffb", null))
        assertEquals("a b", HelpRules.requester("a\u2028b", null))
        assertEquals("ab", HelpRules.requester("a\uD800b", null)) // a lone surrogate would be refused by the server
        assertEquals("Ян \uD83D\uDE80", HelpRules.requester("Ян \uD83D\uDE80", null))
    }

    @Test
    fun theRequesterIsCutWithoutSplittingASurrogatePair() {
        val max = "x".repeat(HelpRules.MAX_NAME)
        assertEquals(max, HelpRules.requester(max, null))
        assertEquals(max, HelpRules.requester(max + "yyy", null))
        val emoji = "\uD83D\uDE80"
        val cut = HelpRules.requester("x".repeat(HelpRules.MAX_NAME - 1) + emoji, null)!!
        assertEquals("x".repeat(HelpRules.MAX_NAME - 1), cut)
        assertTrue(cut.length <= HelpRules.MAX_NAME)
    }

    // ---- did it page anyone ----

    @Test
    fun theLevelIsReadFromTheAnswerOnlyWhenItIsANonNegativeNumber() {
        assertEquals(2, HelpRules.levelOf(buildJsonObject { put("escalation_level", 2) }))
        assertNull(HelpRules.levelOf(buildJsonObject { put("escalation_level", "2") }))
        assertNull(HelpRules.levelOf(buildJsonObject { put("escalation_level", -1) }))
        assertNull(HelpRules.levelOf(buildJsonObject { put("escalation_level", 1.5) }))
        assertNull(HelpRules.levelOf(buildJsonObject { put("escalation_level", JsonNull) }))
        assertNull(HelpRules.levelOf(buildJsonObject { put("id", "i-1") }))
        assertNull(HelpRules.levelOf(buildJsonArray { }))
        assertNull(HelpRules.levelOf(JsonPrimitive(3)))
        assertNull(HelpRules.levelOf(null))
    }

    @Test
    fun onlyTheNextLevelOrAnUnreadableAnswerCountsAsPaged() {
        assertEquals(EscalationEffect.Paged, HelpRules.effectOf(0, 1))
        assertEquals(EscalationEffect.Paged, HelpRules.effectOf(4, 5))
        assertEquals(EscalationEffect.Paged, HelpRules.effectOf(0, null))
        assertEquals(EscalationEffect.NobodyPaged, HelpRules.effectOf(1, 1)) // the server's "no change": nothing left to page, muted
        assertEquals(EscalationEffect.NobodyPaged, HelpRules.effectOf(2, 1))
        assertEquals(EscalationEffect.AlreadyAt(3), HelpRules.effectOf(1, 3)) // escalated meanwhile: this press paged nobody
        assertEquals(EscalationEffect.AlreadyAt(Int.MAX_VALUE), HelpRules.effectOf(0, Int.MAX_VALUE))
        assertEquals(EscalationEffect.NobodyPaged, HelpRules.effectOf(Int.MAX_VALUE, Int.MAX_VALUE)) // no overflow at the top
    }

    @Test
    fun theRequesterIsTheFreshProfileOfTheSignedInUserElseTheSession() {
        assertEquals("Аня Новая", HelpRules.requesterOf("u-1", "Аня", "a@b.test", "u-1", "Аня Новая", "a@b.test"))
        // the profile removed the name: its email, not the stale session name
        assertEquals("new@b.test", HelpRules.requesterOf("u-1", "Аня", "a@b.test", "u-1", null, "new@b.test"))
        // no profile yet, or one of another account: the session
        assertEquals("Аня", HelpRules.requesterOf("u-1", "Аня", "a@b.test", null, null, null))
        assertEquals("Аня", HelpRules.requesterOf("u-1", "Аня", "a@b.test", "u-2", "Борис", "b@b.test"))
        assertEquals("a@b.test", HelpRules.requesterOf("u-1", " ", "a@b.test", null, null, null))
    }

    @Test
    fun aCallIsPendingWhileItsDependentNoteIsQueued() {
        val esc = action("e", "inc-1", IncidentAction.ESCALATE, expectLevel = 0)
        val note = action("n", "inc-1", IncidentAction.NOTE, text = "Запрошена помощь").copy(after = "e")
        assertTrue(HelpRules.pending(listOf(esc, note), "inc-1"))
        assertTrue(HelpRules.pending(listOf(note), "inc-1")) // the escalation went, the note still waits
        assertFalse(HelpRules.pending(listOf(note), "inc-2"))
        // a plain escalation or note (not a call for help) does not block it
        assertFalse(HelpRules.pending(listOf(esc, action("n2", "inc-1", IncidentAction.NOTE, text = "x")), "inc-1"))
    }

    // ---- over HTTP, through the repository ----

    private val companyA = "11111111-1111-4111-8111-111111111111"
    private var current: String? = companyA
    private var online = true
    private var escalateAnswer: () -> HttpResponse = { incidentJson(level = 1) }
    private var noteAnswer: () -> HttpResponse = { reply(201, """{"id":"ev-1","at":"2026-12-23T10:00:00Z","type":"note","actor_id":"u-1","data":{}}""") }
    private val transport = FakeTransport { r ->
        if (!online) throw TransportException(TransportException.Kind.NETWORK)
        when {
            r.method == "POST" && r.url.endsWith("/escalate") -> escalateAnswer()
            r.method == "POST" && r.url.endsWith("/notes") -> noteAnswer()
            else -> HttpResponse(204, emptyMap(), "")
        }
    }
    private val api = ApiClient(config = { ApiConfig.forRegion(Region.RU) }, transport = transport, accessToken = { "acc" }, company = { current })
    private var now = 1_700_000_000_000L
    private val storage = InMemoryQueueStorage()
    private var queue = OfflineQueue(storage, { now })
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private var keys = 0
    private fun repo(q: OfflineQueue = queue) =
        IncidentsRepository(HttpIncidentsSource(api), q, scope, { now }, { "key-${++keys}" }, retryStartMillis = 3_600_000, company = { current })

    private fun incidentJson(level: Int) =
        reply(200, """{"id":"inc-1","number":7,"status":"triggered","severity":"critical","title":"t","escalated":true,"escalation_level":$level}""")

    private fun bodyOf(r: HttpRequest) = ApiJson.instance.parseToJsonElement(r.body ?: "").jsonObject

    private fun open(q: OfflineQueue = queue) = runBlocking { q.open(QueueOwner("ru", "u-1")) }

    @After
    fun stop() {
        scope.cancel()
    }

    @Test
    fun onlineItEscalatesWithTheLevelOnScreenThenWritesTheNote() = runBlocking {
        open()
        assertEquals(HelpOutcome.Paged(NoteFate.Sent), repo().callHelp("inc-1", 0, "  Запрошена помощь: Аня К. "))
        val (escalate, note) = transport.requests
        assertEquals(2, transport.requests.size)
        assertTrue(escalate.url, escalate.url.endsWith("/api/v1/incidents/inc-1/escalate"))
        assertEquals(setOf("expect_level"), bodyOf(escalate).keys) // the existing call: no new field
        assertEquals(0, bodyOf(escalate)["expect_level"]?.jsonPrimitive?.content?.toInt())
        assertTrue(note.url, note.url.endsWith("/api/v1/incidents/inc-1/notes"))
        assertEquals(setOf("text"), bodyOf(note).keys)
        assertEquals("Запрошена помощь: Аня К.", bodyOf(note)["text"]?.jsonPrimitive?.content)
        // each call its own key, both to the company the press was made in
        assertEquals("key-1", escalate.headers["Idempotency-Key"])
        assertEquals("key-2", note.headers["Idempotency-Key"])
        assertEquals(companyA, escalate.headers[CompanyRoutes.HEADER])
        assertEquals(companyA, note.headers[CompanyRoutes.HEADER])
        assertTrue(queue.actions.value.isEmpty())
    }

    @Test
    fun aLevelThatDidNotMovePagedNobodyAndWritesNoNote() = runBlocking {
        open()
        escalateAnswer = { incidentJson(level = 2) }
        assertEquals(HelpOutcome.NobodyPaged, repo().callHelp("inc-1", 2, "Запрошена помощь"))
        assertEquals(1, transport.requests.size)
        assertTrue(queue.actions.value.isEmpty())
    }

    @Test
    fun anIncidentAlreadyFurtherIsSaidAndGetsNoNote() = runBlocking {
        open()
        escalateAnswer = { incidentJson(level = 3) } // the timer or a colleague escalated meanwhile (already_applied)
        assertEquals(HelpOutcome.AlreadyAtLevel(3), repo().callHelp("inc-1", 1, "Запрошена помощь"))
        assertEquals(1, transport.requests.size)
        assertTrue(queue.actions.value.isEmpty())
    }

    @Test
    fun anUnreadable2xxCountsAsDone() = runBlocking {
        open()
        escalateAnswer = { reply(200, "not json") }
        assertEquals(HelpOutcome.Paged(NoteFate.Sent), repo().callHelp("inc-1", 0, "Запрошена помощь"))
        assertEquals(2, transport.requests.size)
    }

    @Test
    fun aRefusedEscalationIsShownAndLeavesNoNote() = runBlocking {
        open()
        escalateAnswer = { reply(409, """{"error":{"code":"invalid_state","message":"resolved"}}""") }
        assertEquals(HelpOutcome.Rejected(ApiErrorCode.INVALID_STATE), repo().callHelp("inc-1", 0, "Запрошена помощь"))
        escalateAnswer = { reply(403, """{"error":{"code":"forbidden","message":"no"}}""") }
        assertEquals(HelpOutcome.Rejected(ApiErrorCode.FORBIDDEN), repo().callHelp("inc-1", 0, "Запрошена помощь"))
        assertTrue(transport.requests.all { it.url.endsWith("/escalate") })
        assertTrue(queue.actions.value.isEmpty())
    }

    @Test
    fun aRefusedNoteAfterAPageSaysTheHelpWasCalledWithoutIt() = runBlocking {
        open()
        noteAnswer = { reply(403, """{"error":{"code":"forbidden","message":"no"}}""") }
        assertEquals(HelpOutcome.Paged(NoteFate.Failed(ApiErrorCode.FORBIDDEN)), repo().callHelp("inc-1", 0, "Запрошена помощь"))
        assertTrue(queue.actions.value.isEmpty())
    }

    @Test
    fun aNoteThatLosesTheConnectionIsQueuedBehindThePage() = runBlocking {
        open()
        noteAnswer = { throw TransportException(TransportException.Kind.NETWORK) }
        assertEquals(HelpOutcome.Paged(NoteFate.Queued), repo().callHelp("inc-1", 0, "Запрошена помощь"))
        val waiting = queue.actions.value.single()
        assertEquals(IncidentAction.NOTE, waiting.kind)
        assertEquals("key-2", waiting.key) // the key of the attempt: a note that did arrive is not written twice
        assertEquals(companyA, waiting.org)
    }

    @Test
    fun offlineBothAreQueuedTheEscalationFirstAndGoOutInOrder() = runBlocking {
        open()
        online = false
        assertEquals(HelpOutcome.Queued(noteSaved = true), repo().callHelp("inc-1", 4, "Запрошена помощь"))
        val (escalate, note) = queue.actions.value
        assertEquals(IncidentAction.ESCALATE, escalate.kind)
        assertEquals(4, escalate.expectLevel)
        assertEquals("key-1", escalate.key) // the key of the failed attempt
        assertEquals(IncidentAction.NOTE, note.kind)
        assertEquals("Запрошена помощь", note.text)
        assertEquals("key-1", note.after) // the note depends on its escalation
        assertNull(escalate.after)
        assertEquals(companyA, escalate.org)
        assertEquals(companyA, note.org)

        online = true
        escalateAnswer = { incidentJson(level = 5) }
        val before = transport.requests.size
        assertEquals(FlushResult.Done(sent = 2, remaining = 0), repo().flushNow())
        assertTrue(transport.requests[before].url.endsWith("/escalate"))
        assertEquals("key-1", transport.requests[before].headers["Idempotency-Key"])
        assertEquals(4, bodyOf(transport.requests[before])["expect_level"]?.jsonPrimitive?.content?.toInt())
        assertTrue(transport.requests[before + 1].url.endsWith("/notes"))
    }

    /** Queues a call for help of inc-1 at level 0 offline, then brings the connection back. */
    private suspend fun queuedCall(): Int {
        open()
        online = false
        assertEquals(HelpOutcome.Queued(noteSaved = true), repo().callHelp("inc-1", 0, "Запрошена помощь"))
        online = true
        return transport.requests.size
    }

    @Test
    fun aQueuedEscalationThatPagedNobodyTakesItsNoteAlong() = runBlocking {
        val before = queuedCall()
        escalateAnswer = { incidentJson(level = 0) } // nothing left to page
        assertEquals(FlushResult.Done(sent = 1, remaining = 0), repo().flushNow())
        assertEquals(1, transport.requests.size - before) // the escalation only
        assertTrue(queue.actions.value.isEmpty())
        val reported = queue.rejections.value.single()
        assertEquals(IncidentAction.NOTE, reported.kind)
        assertEquals(dev.dozor.incidents.queue.RejectReason.NO_ESCALATION, reported.reason)
        assertEquals("Запрошена помощь", reported.noteText)
    }

    @Test
    fun aQueuedEscalationThatFindsTheIncidentFurtherTakesItsNoteAlong() = runBlocking {
        val before = queuedCall()
        escalateAnswer = { incidentJson(level = 2) }
        repo().flushNow()
        assertEquals(1, transport.requests.size - before)
        assertTrue(queue.actions.value.isEmpty())
        assertEquals(listOf(IncidentAction.NOTE), queue.rejections.value.map { it.kind })
    }

    @Test
    fun aRefusedQueuedEscalationTakesItsNoteAlong() = runBlocking {
        val before = queuedCall()
        escalateAnswer = { reply(409, """{"error":{"code":"invalid_state","message":"resolved"}}""") }
        repo().flushNow()
        assertEquals(1, transport.requests.size - before)
        assertTrue(queue.actions.value.isEmpty())
        assertEquals(
            listOf(IncidentAction.ESCALATE to dev.dozor.incidents.queue.RejectReason.SERVER_REFUSED, IncidentAction.NOTE to dev.dozor.incidents.queue.RejectReason.NO_ESCALATION),
            queue.rejections.value.map { it.kind to it.reason },
        )
    }

    @Test
    fun anExpiredQueuedEscalationTakesItsNoteAlong() = runBlocking {
        val before = queuedCall()
        now += OfflineQueue.MAX_AGE_MILLIS + 1
        repo().flushNow()
        assertEquals(before, transport.requests.size) // nothing sent
        assertTrue(queue.actions.value.isEmpty())
        assertEquals(listOf(IncidentAction.ESCALATE, IncidentAction.NOTE), queue.rejections.value.map { it.kind })
    }

    @Test
    fun anEscalationGivenUpAfterTooManyAttemptsTakesItsNoteAlong() = runBlocking {
        val q = OfflineQueue(InMemoryQueueStorage(), { now }, maxAttempts = 1)
        open(q)
        online = false
        assertEquals(HelpOutcome.Queued(noteSaved = true), repo(q).callHelp("inc-1", 0, "Запрошена помощь"))
        online = true
        escalateAnswer = { reply(503, """{"error":{"code":"unavailable","message":"later"}}""") }
        repo(q).flushNow()
        assertTrue(q.actions.value.isEmpty())
        assertEquals(listOf(IncidentAction.ESCALATE, IncidentAction.NOTE), q.rejections.value.map { it.kind })
    }

    @Test
    fun aNoteWhoseEscalationIsGoneFromAStoredFileIsNotLoaded() = runBlocking {
        val esc = action("e", "", IncidentAction.ESCALATE, expectLevel = 0) // damaged: no incident id, dropped on load
        val note = action("n", "inc-1", IncidentAction.NOTE, text = "Запрошена помощь").copy(after = "e")
        val plain = action("p", "inc-1", IncidentAction.NOTE, text = "своя заметка")
        val store = InMemoryQueueStorage()
        OfflineQueue(store, { now }).also { it.open(QueueOwner("ru", "u-1")); it.add(esc); it.add(note); it.add(plain) }
        val again = OfflineQueue(store, { now })
        again.open(QueueOwner("ru", "u-1"))
        assertEquals(listOf("p"), again.actions.value.map { it.key })
        assertTrue(again.rejections.value.any { it.kind == IncidentAction.NOTE && it.reason == dev.dozor.incidents.queue.RejectReason.NO_ESCALATION })
    }

    @Test
    fun aSecondPressWhileACallIsQueuedQueuesNothing() = runBlocking {
        open()
        online = false
        val r = repo()
        assertEquals(HelpOutcome.Queued(noteSaved = true), r.callHelp("inc-1", 0, "Запрошена помощь"))
        assertEquals(HelpOutcome.AlreadyWaiting, r.callHelp("inc-1", 0, "Запрошена помощь"))
        assertEquals(2, queue.actions.value.size)
        // another incident is not blocked
        assertEquals(HelpOutcome.Queued(noteSaved = true), r.callHelp("inc-2", 0, "Запрошена помощь"))
    }

    @Test
    fun anEarlierWaitingActionOfTheIncidentKeepsItsPlace() = runBlocking {
        open()
        online = false
        val r = repo()
        assertEquals(ActionOutcome.Queued, r.perform(IncidentAction.ACK, "inc-1"))
        online = true
        val before = transport.requests.size
        assertEquals(HelpOutcome.Queued(noteSaved = true), r.callHelp("inc-1", 0, "Запрошена помощь"))
        assertEquals(before, transport.requests.size) // nothing overtook the waiting ack
        assertEquals(listOf(IncidentAction.ACK, IncidentAction.ESCALATE, IncidentAction.NOTE), queue.actions.value.map { it.kind })
    }

    @Test
    fun withoutAKnownCompanyBothWait() = runBlocking {
        open()
        current = null
        assertEquals(HelpOutcome.Queued(noteSaved = true), repo().callHelp("inc-1", 0, "Запрошена помощь"))
        assertTrue(transport.requests.isEmpty())
    }

    @Test
    fun aFullQueueSaysWhatWasNotSaved() = runBlocking {
        val small = OfflineQueue(InMemoryQueueStorage(), { now }, maxActions = 1)
        open(small)
        online = false
        assertEquals(HelpOutcome.Queued(noteSaved = false), repo(small).callHelp("inc-1", 0, "Запрошена помощь"))
        assertEquals(listOf(IncidentAction.ESCALATE), small.actions.value.map { it.kind })
        assertEquals(HelpOutcome.NotSaved, repo(small).callHelp("inc-2", 0, "Запрошена помощь"))
    }

    @Test
    fun malformedInputSendsNothing() = runBlocking {
        open()
        val r = repo()
        assertEquals(HelpOutcome.Rejected(ApiErrorCode.VALIDATION_FAILED), r.callHelp("inc-1", 0, "  \n "))
        assertEquals(HelpOutcome.Rejected(ApiErrorCode.VALIDATION_FAILED), r.callHelp("inc-1", 0, "x".repeat(HttpIncidentsSource.MAX_NOTE_LENGTH + 1)))
        assertEquals(HelpOutcome.Rejected(ApiErrorCode.VALIDATION_FAILED), r.callHelp("inc-1", -1, "Запрошена помощь"))
        assertEquals(HelpOutcome.Rejected(ApiErrorCode.VALIDATION_FAILED), r.callHelp("../x", 0, "Запрошена помощь"))
        assertTrue(transport.requests.isEmpty())
        assertTrue(queue.actions.value.isEmpty())
        // exactly at the bound is fine
        assertEquals(HelpOutcome.Paged(NoteFate.Sent), r.callHelp("inc-1", 0, "x".repeat(HttpIncidentsSource.MAX_NOTE_LENGTH)))
    }

    @Test
    fun withoutASessionNothingIsSent() = runBlocking {
        assertEquals(HelpOutcome.SessionEnded, repo().callHelp("inc-1", 0, "Запрошена помощь")) // the queue was never opened
        assertTrue(transport.requests.isEmpty())
    }

    @Test
    fun aSourceThatCannotReadTheAnswerStillSendsTheEscalation() = runBlocking {
        open()
        val sent = ArrayList<IncidentAction>()
        val bare = object : IncidentsSource {
            override suspend fun list(filter: IncidentFilter, userId: String, cursor: String?) = IncidentPage(emptyList(), null)
            override suspend fun get(id: String, org: String?): IncidentDetail = throw dev.dozor.core.api.ApiException(ApiErrorCode.NOT_FOUND, 404)
            override suspend fun send(action: dev.dozor.incidents.queue.QueuedAction) {
                sent += action.kind
            }
        }
        val r = IncidentsRepository(bare, queue, scope, { now }, { "k-${++keys}" }, company = { current })
        assertEquals(HelpOutcome.Paged(NoteFate.Sent), r.callHelp("inc-1", 0, "Запрошена помощь"))
        assertEquals(listOf(IncidentAction.ESCALATE, IncidentAction.NOTE), sent)
    }
}
