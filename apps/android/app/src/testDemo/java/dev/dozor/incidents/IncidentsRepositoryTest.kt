package dev.dozor.incidents

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.incidents.queue.FlushResult
import dev.dozor.incidents.queue.OfflineQueue
import dev.dozor.incidents.queue.QueueOwner
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The send-or-queue decision, with the fake server (which de-duplicates by Idempotency-Key like the real one). */
class IncidentsRepositoryTest {
    private var now = 1_700_000_000_000L
    private val server = FakeIncidentsSource(clock = { now })
    private val storage = InMemoryQueueStorage()
    private val queue = OfflineQueue(storage, { now })
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private var keyCounter = 0
    private val repo = IncidentsRepository(
        source = server,
        queue = queue,
        scope = scope,
        clock = { now },
        newKey = { "key-${++keyCounter}" },
        retryStartMillis = 3_600_000, // the background retry never fires inside a test
    )

    @After
    fun stop() {
        scope.cancel()
    }

    private fun open() = runBlocking { queue.open(QueueOwner("ru", "u-1")) }

    @Test
    fun anOnlineActionIsSentAtOnce() = runBlocking {
        open()
        assertEquals(ActionOutcome.Sent, repo.perform(IncidentAction.ACK, "inc-147"))
        assertEquals(listOf("key-1"), server.applied.map { it.key })
        assertTrue(queue.actions.value.isEmpty())
        assertEquals(IncidentStatus.ACKNOWLEDGED, repo.get("inc-147").incident.status)
    }

    @Test
    fun anOfflineActionIsQueuedWithItsKeyAndSentOnceWhenTheConnectionIsBack() = runBlocking {
        open()
        server.offline = true
        assertEquals(ActionOutcome.Queued, repo.perform(IncidentAction.ACK, "inc-147"))
        assertEquals("key-1", queue.actions.value.single().key)
        server.offline = false
        assertEquals(FlushResult.Done(sent = 1, remaining = 0), repo.flushNow())
        assertEquals(listOf("key-1"), server.applied.map { it.key })
        assertEquals(IncidentStatus.ACKNOWLEDGED, repo.get("inc-147").incident.status)
    }

    @Test
    fun aLostAnswerIsRetriedWithTheSameKeyAndAppliedOnce() = runBlocking {
        open()
        server.dropNextAnswer = true // the server did it, the phone never heard
        assertEquals(ActionOutcome.Queued, repo.perform(IncidentAction.NOTE, "inc-147", text = "restarted"))
        repo.flushNow()
        assertEquals(listOf("key-1", "key-1"), server.received.map { it.key }) // sent twice with the same key
        assertEquals(1, server.applied.size) // applied once
        assertEquals(1, repo.get("inc-147").timeline.count { it.kind == TimelineKind.NOTE })
    }

    @Test
    fun anIncidentWithQueuedActionsGetsTheNextOneBehindThemEvenWhenOnline() = runBlocking {
        open()
        server.offline = true
        repo.perform(IncidentAction.NOTE, "inc-147", text = "first")
        server.offline = false // the connection is back, but "first" has not been flushed yet
        assertEquals(ActionOutcome.Queued, repo.perform(IncidentAction.RESOLVE, "inc-147"))
        assertTrue(server.received.isEmpty()) // nothing overtook the queued note
        repo.flushNow()
        assertEquals(listOf(IncidentAction.NOTE, IncidentAction.RESOLVE), server.applied.map { it.kind })
    }

    @Test
    fun anotherIncidentIsNotHeldBehindTheQueuedOne() = runBlocking {
        open()
        server.offline = true
        repo.perform(IncidentAction.ACK, "inc-147")
        server.offline = false
        assertEquals(ActionOutcome.Sent, repo.perform(IncidentAction.ACK, "inc-146"))
        assertEquals(listOf("inc-146"), server.applied.map { it.incidentId })
    }

    @Test
    fun aRefusalIsReturnedAtOnceAndNotQueued() = runBlocking {
        open()
        val outcome = repo.perform(IncidentAction.ESCALATE, "inc-144") // already resolved in the demo data
        assertEquals(ActionOutcome.Rejected(ApiErrorCode.INVALID_STATE), outcome)
        assertTrue(queue.actions.value.isEmpty())
        assertTrue(queue.rejections.value.isEmpty()) // reported through the return value, once
    }

    @Test
    fun aTakenIncidentCanBeEscalatedByHand() = runBlocking {
        open()
        assertEquals(ActionOutcome.Sent, repo.perform(IncidentAction.ACK, "inc-147"))
        assertEquals(ActionOutcome.Sent, repo.perform(IncidentAction.ESCALATE, "inc-147")) // Q-40
        assertTrue(repo.get("inc-147").incident.escalated)
    }

    @Test
    fun aStaleExpectedLevelEscalatesNothing() = runBlocking {
        open()
        assertEquals(ActionOutcome.Sent, repo.perform(IncidentAction.ESCALATE, "inc-147", expectLevel = 0))
        assertEquals(1, repo.get("inc-147").incident.escalationLevel)
        // The same level again (a double tap or a replay): 200, the level stays.
        assertEquals(ActionOutcome.Sent, repo.perform(IncidentAction.ESCALATE, "inc-147", expectLevel = 0))
        assertEquals(1, repo.get("inc-147").incident.escalationLevel)
        assertEquals(ActionOutcome.Sent, repo.perform(IncidentAction.ESCALATE, "inc-147", expectLevel = 1))
        assertEquals(2, repo.get("inc-147").incident.escalationLevel)
    }

    @Test
    fun aServerErrorQueuesTheAction() = runBlocking {
        open()
        server.failNextWith = ApiException(ApiErrorCode.UNAVAILABLE, 503)
        assertEquals(ActionOutcome.Queued, repo.perform(IncidentAction.SNOOZE, "inc-147", minutes = 30))
        assertEquals(30, queue.actions.value.single().minutes)
    }

    @Test
    fun aDeadSessionIsReportedNotQueued() = runBlocking {
        open()
        server.failNextWith = ApiException(ApiErrorCode.UNAUTHENTICATED, 401)
        assertEquals(ActionOutcome.SessionEnded, repo.perform(IncidentAction.ACK, "inc-147"))
        assertTrue(queue.actions.value.isEmpty())
    }

    @Test
    fun withNoSessionNothingIsSentOrSaved() = runBlocking {
        assertEquals(ActionOutcome.SessionEnded, repo.perform(IncidentAction.ACK, "inc-147"))
        assertTrue(server.received.isEmpty())
    }

    @Test
    fun aFullQueueRefusesAndTellsTheCaller() = runBlocking {
        val q = OfflineQueue(InMemoryQueueStorage(), { now }, maxActions = 1)
        q.open(QueueOwner("ru", "u-1"))
        val r = IncidentsRepository(server, q, scope, { now }, { "k${++keyCounter}" }, 3_600_000)
        server.offline = true
        assertEquals(ActionOutcome.Queued, r.perform(IncidentAction.ACK, "inc-147"))
        assertEquals(ActionOutcome.NotSaved, r.perform(IncidentAction.ACK, "inc-146"))
        assertEquals(1, q.actions.value.size)
    }

    @Test
    fun invalidInputNeverLeavesThePhone() = runBlocking {
        open()
        assertEquals(ActionOutcome.Rejected(ApiErrorCode.VALIDATION_FAILED), repo.perform(IncidentAction.NOTE, "inc-147", text = "   "))
        assertEquals(ActionOutcome.Rejected(ApiErrorCode.VALIDATION_FAILED), repo.perform(IncidentAction.SNOOZE, "inc-147", minutes = 5000))
        assertTrue(server.received.isEmpty())
    }

    @Test
    fun theNoteIsTrimmedBeforeItIsSaved() = runBlocking {
        open()
        server.offline = true
        repo.perform(IncidentAction.NOTE, "inc-147", text = "  hello  ")
        assertEquals("hello", queue.actions.value.single().text)
    }

    @Test
    fun aSendThatFailsAfterSignOutAndSignInOfAnotherUserNeverLandsInTheNewQueue() = runBlocking {
        open()
        val entered = kotlinx.coroutines.CompletableDeferred<Unit>()
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val gated = object : IncidentsSource by server {
            override suspend fun send(action: dev.dozor.incidents.queue.QueuedAction) {
                entered.complete(Unit)
                gate.await()
                throw ApiException(ApiErrorCode.NETWORK)
            }
        }
        val gatedRepo = IncidentsRepository(gated, queue, scope, { now }, { "late-key" }, 3_600_000)
        val outcome = async(Dispatchers.Default) { gatedRepo.perform(IncidentAction.NOTE, "inc-147", text = "user A note") }
        entered.await()
        queue.close() // user A signs out
        queue.open(QueueOwner("ru", "u-2")) // user B signs in
        gate.complete(Unit)
        assertEquals(ActionOutcome.SessionEnded, outcome.await())
        assertTrue(queue.actions.value.isEmpty())
        assertEquals(null, storage.content)
    }

    @Test
    fun aServerErrorNoticeDoesNotClaimNoConnection() = runBlocking {
        open()
        server.failNextWith = ApiException(ApiErrorCode.INTERNAL, 500)
        assertEquals(ActionOutcome.Queued, repo.perform(IncidentAction.ACK, "inc-147"))
    }

    @Test
    fun aRefusal401WhileSignedInIsARefusalNotSessionEnded() = runBlocking {
        val q = OfflineQueue(InMemoryQueueStorage(), { now }, sessionActive = { true })
        q.open(QueueOwner("ru", "u-1"))
        val r = IncidentsRepository(server, q, scope, { now }, { "k1" }, 3_600_000)
        server.failNextWith = ApiException(ApiErrorCode.UNAUTHENTICATED, 401)
        assertEquals(ActionOutcome.Rejected(ApiErrorCode.UNAUTHENTICATED), r.perform(IncidentAction.ACK, "inc-147"))
    }

    @Test
    fun theCompanyOfAnAlertWinsOverTheCurrentOneAndAColdStartWaits() = runBlocking {
        // T-415: the action carries the company its page names; without one and before the company is known, it is queued
        open()
        var current: String? = "11111111-1111-4111-8111-111111111111"
        val page = "22222222-2222-4222-8222-222222222222"
        val r = IncidentsRepository(server, queue, scope, { now }, { "k-${++keyCounter}" }, 3_600_000, company = { current })
        assertEquals(ActionOutcome.Sent, r.perform(IncidentAction.ACK, "inc-147", org = page))
        assertEquals(page, server.received.last().org)
        current = null
        assertEquals(ActionOutcome.Queued, r.perform(IncidentAction.SNOOZE, "inc-146", minutes = 10))
        assertEquals(1, server.received.size)
        current = "11111111-1111-4111-8111-111111111111"
        assertEquals(FlushResult.Done(sent = 1, remaining = 0), r.flushNow())
        assertEquals(null, server.received.last().org) // sent with the current company of the client
        assertEquals(2, server.received.size)
    }

    @Test
    fun twoActionsOfOneIncidentOnTheOnlinePathStayInOrder() = runBlocking {
        open()
        val a = async(Dispatchers.Default) { repo.perform(IncidentAction.NOTE, "inc-147", text = "one") }
        val b = async(Dispatchers.Default) { repo.perform(IncidentAction.NOTE, "inc-147", text = "two") }
        a.await(); b.await()
        assertEquals(2, server.applied.size)
        assertTrue(queue.actions.value.isEmpty())
    }
}
