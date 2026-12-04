package dev.dozor.incidents

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.incidents.queue.EnqueueResult
import dev.dozor.incidents.queue.FlushResult
import dev.dozor.incidents.queue.OfflineQueue
import dev.dozor.incidents.queue.QueueOwner
import dev.dozor.incidents.queue.RejectReason
import dev.dozor.incidents.queue.SendOutcome
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OfflineQueueTest {
    private val owner = QueueOwner("ru", "u-1")
    private var now = 1_000_000L
    private val storage = InMemoryQueueStorage()

    private fun queue(
        max: Int = 50,
        attempts: Int = 8,
        age: Long = 24L * 3600 * 1000,
        store: InMemoryQueueStorage = storage,
        sessionActive: Boolean = false,
    ) = OfflineQueue(store, { now }, max, attempts, age, { sessionActive })

    private fun opened(q: OfflineQueue = queue()) = q.also { runBlocking { it.open(owner) } }

    /** A sender that records what it was given and fails the keys in [failing] with the scripted error. */
    private class Sender(val failing: MutableMap<String, ApiException> = HashMap()) {
        val sent = ArrayList<String>()
        val tried = ArrayList<String>()
        suspend fun send(a: dev.dozor.incidents.queue.QueuedAction) {
            tried += a.key
            failing[a.key]?.let { throw it }
            sent += a.key
        }
    }

    private fun net() = ApiException(ApiErrorCode.NETWORK)
    private fun busy() = ApiException(ApiErrorCode.UNAVAILABLE, 503)

    // ---- owner binding ----

    @Test
    fun queuedActionsSurviveARestartForTheSameOwner() = runBlocking {
        val q = opened()
        assertEquals(EnqueueResult.Queued, q.add(action("k1", text = null)))
        assertEquals(EnqueueResult.Queued, q.add(action("k2", "inc-2", IncidentAction.NOTE, text = "hello")))
        val again = queue()
        again.open(owner)
        assertEquals(listOf("k1", "k2"), again.actions.value.map { it.key })
        assertEquals("hello", again.actions.value[1].text)
    }

    @Test
    fun aFileOfAnotherUserIsDiscardedOnLoad() = runBlocking {
        opened().add(action("k1"))
        val other = queue()
        other.open(QueueOwner("ru", "u-2"))
        assertTrue(other.actions.value.isEmpty())
        assertNull(storage.content) // and deleted, so the first user's actions never reach the second
    }

    @Test
    fun aFileOfAnotherRegionIsDiscardedOnLoad() = runBlocking {
        opened().add(action("k1"))
        val other = queue()
        other.open(QueueOwner("eu", "u-1"))
        assertTrue(other.actions.value.isEmpty())
        assertNull(storage.content)
    }

    @Test
    fun aDamagedFileGivesAnEmptyQueueAndIsDeleted() = runBlocking {
        storage.content = "{not json"
        val q = opened()
        assertTrue(q.actions.value.isEmpty())
        assertNull(storage.content)
    }

    @Test
    fun closeClearsMemoryAndFileAndNothingCanBeEnqueuedAfterIt() = runBlocking {
        val q = opened()
        q.add(action("k1"))
        q.close()
        assertTrue(q.actions.value.isEmpty())
        assertNull(storage.content)
        assertFalse(q.isOpen)
        assertEquals(EnqueueResult.Closed, q.add(action("k2")))
        assertNull(storage.content)
    }

    @Test
    fun aLateWriteFromAFlushThatWasInFlightNeverRevivesTheQueue() = runBlocking {
        val q = opened()
        q.add(action("k1"))
        q.add(action("k2", "inc-2"))
        val gate = CompletableDeferred<Unit>()
        val entered = CompletableDeferred<Unit>()
        val flush = async(start = CoroutineStart.UNDISPATCHED) {
            q.flush {
                entered.complete(Unit)
                gate.await() // the send is "on the network" while the user signs out
            }
        }
        entered.await()
        q.close() // sign-out
        gate.complete(Unit)
        assertEquals(FlushResult.Closed, flush.await())
        assertTrue(q.actions.value.isEmpty())
        assertNull(storage.content) // the finished send did not write the old content back
        assertTrue(q.rejections.value.isEmpty())
    }

    @Test
    fun aFlushThatStartsAfterCloseDoesNothing() = runBlocking {
        val q = opened()
        q.add(action("k1"))
        q.close()
        val s = Sender()
        assertEquals(FlushResult.Closed, q.flush(s::send))
        assertTrue(s.tried.isEmpty())
    }

    @Test
    fun closeThenOpenForTheNextUserStartsEmpty() = runBlocking {
        val q = opened()
        q.add(action("k1"))
        q.close()
        q.open(QueueOwner("ru", "u-2"))
        assertTrue(q.actions.value.isEmpty())
        assertEquals(EnqueueResult.Queued, q.add(action("k9")))
    }

    // ---- idempotency ----

    @Test
    fun theKeyNeverChangesAcrossRetriesAndRestarts() = runBlocking {
        val q = opened()
        q.add(action("k-fixed"))
        val s = Sender(mutableMapOf("k-fixed" to net()))
        q.flush(s::send)
        val restarted = queue()
        restarted.open(owner)
        s.failing.clear()
        restarted.flush(s::send)
        assertEquals(listOf("k-fixed", "k-fixed"), s.tried)
        assertEquals(listOf("k-fixed"), s.sent)
    }

    @Test
    fun theSameKeyIsNotQueuedTwice() = runBlocking {
        val q = opened()
        q.add(action("k1"))
        assertEquals(EnqueueResult.Queued, q.add(action("k1")))
        assertEquals(1, q.actions.value.size)
    }

    // ---- bound ----

    @Test
    fun theQueueIsBounded() = runBlocking {
        val q = opened(queue(max = 3))
        repeat(3) { assertEquals(EnqueueResult.Queued, q.add(action("k$it"))) }
        assertEquals(EnqueueResult.Full, q.add(action("k3")))
        assertEquals(3, q.actions.value.size)
    }

    @Test
    fun aFileLargerThanTheBoundIsCutOnLoad() = runBlocking {
        val big = opened(queue(max = 5))
        repeat(5) { big.add(action("k$it")) }
        val small = queue(max = 2)
        small.open(owner)
        assertEquals(2, small.actions.value.size)
    }

    @Test
    fun anActionThatCannotBeWrittenIsNotQueued() = runBlocking {
        val q = opened()
        storage.failWrites = true
        assertEquals(EnqueueResult.StorageFailed, q.add(action("k1")))
        assertTrue(q.actions.value.isEmpty())
    }

    // ---- rejection ----

    @Test
    fun aRefusedActionIsDroppedAndReportedOnceWithTheNoteText() = runBlocking {
        val q = opened()
        q.add(action("k1", kind = IncidentAction.NOTE, text = "long note the user wrote"))
        val s = Sender(mutableMapOf("k1" to ApiException(ApiErrorCode.FORBIDDEN, 403)))
        q.flush(s::send)
        assertTrue(q.actions.value.isEmpty())
        val r = q.rejections.value.single()
        assertEquals(RejectReason.SERVER_REFUSED, r.reason)
        assertEquals(ApiErrorCode.FORBIDDEN, r.code)
        assertEquals("long note the user wrote", r.noteText)
        // a later flush does not report it again, and consuming empties the list
        q.flush(s::send)
        assertEquals(1, q.rejections.value.size)
        q.consumeRejections(setOf("k1"))
        assertTrue(q.rejections.value.isEmpty())
        q.flush(s::send)
        assertTrue(q.rejections.value.isEmpty())
    }

    @Test
    fun aRefusalDoesNotBlockTheNextActionOfTheSameIncident() = runBlocking {
        val q = opened()
        q.add(action("a1", "inc-1", IncidentAction.ACK))
        q.add(action("a2", "inc-1", IncidentAction.NOTE, text = "n"))
        val s = Sender(mutableMapOf("a1" to ApiException(ApiErrorCode.INVALID_STATE, 409)))
        q.flush(s::send)
        assertEquals(listOf("a2"), s.sent)
        assertEquals(1, q.rejections.value.size)
    }

    @Test
    fun consumingOnlyRemovesTheShownOnes() = runBlocking {
        val q = opened()
        q.add(action("a1"))
        q.add(action("a2", "inc-2"))
        val s = Sender(mutableMapOf("a1" to ApiException(ApiErrorCode.NOT_FOUND, 404), "a2" to ApiException(ApiErrorCode.NOT_FOUND, 404)))
        q.flush(s::send)
        q.consumeRejections(setOf("a1"))
        assertEquals(listOf("a2"), q.rejections.value.map { it.key })
    }

    @Test
    fun aTwoXxWithAnUnreadableBodyCountsAsSent() = runBlocking {
        val q = opened()
        q.add(action("k1"))
        val s = Sender(mutableMapOf("k1" to ApiException(ApiErrorCode.MALFORMED_RESPONSE, 200)))
        val r = q.flush(s::send)
        assertEquals(FlushResult.Done(sent = 1, remaining = 0), r)
        assertTrue(q.actions.value.isEmpty())
        assertTrue(q.rejections.value.isEmpty())
    }

    @Test
    fun aMalformedAnswerThatWasNotTwoXxIsNotSent() {
        assertEquals(SendOutcome.Rejected(ApiErrorCode.MALFORMED_RESPONSE), OfflineQueue.classify(ApiException(ApiErrorCode.MALFORMED_RESPONSE, 400)))
        assertEquals(SendOutcome.Sent, OfflineQueue.classify(ApiException(ApiErrorCode.MALFORMED_RESPONSE, 201)))
    }

    // ---- attempts and age ----

    @Test
    fun anActionTheServerKeepsFailingIsDroppedAtTheAttemptCap() = runBlocking {
        val q = opened(queue(attempts = 3))
        q.add(action("k1"))
        val s = Sender(mutableMapOf("k1" to busy()))
        q.flush(s::send)
        q.flush(s::send)
        assertEquals(2, q.actions.value.single().attempts)
        assertTrue(q.rejections.value.isEmpty())
        q.flush(s::send)
        assertTrue(q.actions.value.isEmpty())
        assertEquals(RejectReason.TOO_MANY_ATTEMPTS, q.rejections.value.single().reason)
        assertEquals(3, s.tried.size)
    }

    @Test
    fun attemptsArePersistedAcrossARestart() = runBlocking {
        val q = opened(queue(attempts = 3))
        q.add(action("k1"))
        q.flush(Sender(mutableMapOf("k1" to busy()))::send)
        val again = queue(attempts = 3)
        again.open(owner)
        assertEquals(1, again.actions.value.single().attempts)
    }

    @Test
    fun beingOfflineNeverUsesUpAttempts() = runBlocking {
        val q = opened(queue(attempts = 2))
        q.add(action("k1"))
        val s = Sender(mutableMapOf("k1" to net()))
        repeat(10) { q.flush(s::send) }
        assertEquals(1, q.actions.value.size)
        assertEquals(0, q.actions.value.single().attempts)
        assertTrue(q.rejections.value.isEmpty())
    }

    @Test
    fun anActionOlderThanTheMaximumAgeIsDroppedAndReported() = runBlocking {
        val q = opened(queue(age = 1000))
        q.add(action("k1", at = now))
        now += 1001
        val s = Sender()
        q.flush(s::send)
        assertTrue(s.tried.isEmpty())
        assertEquals(RejectReason.EXPIRED, q.rejections.value.single().reason)
    }

    // ---- ordering ----

    @Test
    fun actionsOfOneIncidentGoOutInTheOrderTheyWereTaken() = runBlocking {
        val q = opened()
        q.add(action("a1", "inc-1", IncidentAction.ACK))
        q.add(action("a2", "inc-1", IncidentAction.NOTE, text = "n"))
        q.add(action("a3", "inc-1", IncidentAction.RESOLVE))
        val s = Sender()
        q.flush(s::send)
        assertEquals(listOf("a1", "a2", "a3"), s.sent)
    }

    @Test
    fun aGatedFirstSendLetsNothingOvertakeIt() = runBlocking {
        val q = opened()
        q.add(action("a1", "inc-1", IncidentAction.ACK))
        q.add(action("a2", "inc-1", IncidentAction.RESOLVE))
        val gate = CompletableDeferred<Unit>()
        val tried = ArrayList<String>()
        val sent = ArrayList<String>()
        // UNDISPATCHED: runs up to the first suspension, which is the gated send of a1.
        val flushing = async(start = CoroutineStart.UNDISPATCHED) {
            q.flush { a ->
                tried += a.key
                if (a.key == "a1") gate.await()
                sent += a.key
            }
        }
        assertEquals(listOf("a1"), tried) // a2 waits behind the unfinished a1
        assertTrue(sent.isEmpty())
        q.add(action("a3", "inc-1", IncidentAction.NOTE, text = "late")) // taken while a1 is on the wire
        gate.complete(Unit)
        assertEquals(FlushResult.Done(sent = 3, remaining = 0), flushing.await())
        assertEquals(listOf("a1", "a2", "a3"), sent)
    }

    @Test
    fun aTransientFailureHoldsBackOnlyItsOwnIncident() = runBlocking {
        val q = opened()
        q.add(action("a1", "inc-a", IncidentAction.ACK))
        q.add(action("a2", "inc-a", IncidentAction.RESOLVE))
        q.add(action("b1", "inc-b", IncidentAction.ACK))
        val s = Sender(mutableMapOf("a1" to busy()))
        val r = q.flush(s::send)
        assertEquals(listOf("a1", "b1"), s.tried) // a2 was never tried: it must not overtake a1
        assertEquals(listOf("b1"), s.sent)
        assertEquals(FlushResult.Done(sent = 1, remaining = 2), r)
        s.failing.clear()
        q.flush(s::send)
        assertEquals(listOf("b1", "a1", "a2"), s.sent)
    }

    // ---- session ----

    @Test
    fun anEndedSessionStopsTheFlushAndKeepsTheQueue() = runBlocking {
        val q = opened()
        q.add(action("k1"))
        q.add(action("k2", "inc-2"))
        val s = Sender(mutableMapOf("k1" to ApiException(ApiErrorCode.UNAUTHENTICATED, 401)))
        assertEquals(FlushResult.AuthEnded, q.flush(s::send))
        assertEquals(listOf("k1"), s.tried) // nothing else was sent with a dead session
        assertEquals(2, q.actions.value.size)
        assertEquals(0, q.actions.value.first().attempts)
    }

    @Test
    fun aDamagedStoredActionIsDroppedAsInvalid() = runBlocking {
        val q = opened()
        q.add(action("k1"))
        val r = q.flush { throw IllegalArgumentException("bad incident id") }
        assertEquals(FlushResult.Done(0, 0), r)
        assertEquals(RejectReason.INVALID, q.rejections.value.single().reason)
    }

    // ---- classification table ----

    @Test
    fun classification() {
        fun c(code: ApiErrorCode, status: Int = 0) = OfflineQueue.classify(ApiException(code, status))
        assertEquals(SendOutcome.Transient(false), c(ApiErrorCode.NETWORK))
        assertEquals(SendOutcome.Transient(false), c(ApiErrorCode.TIMEOUT))
        assertEquals(SendOutcome.Transient(true), c(ApiErrorCode.RATE_LIMITED, 429))
        assertEquals(SendOutcome.Transient(true), c(ApiErrorCode.UNAVAILABLE, 503))
        assertEquals(SendOutcome.Transient(true), c(ApiErrorCode.INTERNAL, 500))
        assertEquals(SendOutcome.Transient(true), c(ApiErrorCode.IDEMPOTENCY_IN_PROGRESS, 409))
        assertEquals(SendOutcome.Transient(true), c(ApiErrorCode.UNKNOWN, 502))
        assertEquals(SendOutcome.AuthEnded, c(ApiErrorCode.TOKEN_EXPIRED, 401))
        assertEquals(SendOutcome.Rejected(ApiErrorCode.FORBIDDEN), c(ApiErrorCode.FORBIDDEN, 403))
        assertEquals(SendOutcome.Rejected(ApiErrorCode.INVALID_STATE), c(ApiErrorCode.INVALID_STATE, 409))
        assertEquals(SendOutcome.Rejected(ApiErrorCode.VALIDATION_FAILED), c(ApiErrorCode.VALIDATION_FAILED, 422))
        assertEquals(SendOutcome.Rejected(ApiErrorCode.UNKNOWN), c(ApiErrorCode.UNKNOWN, 418))
    }

    // ---- review round: generation, 408, auth, close, tolerant load ----

    @Test
    fun anEnqueueFromAnOlderSessionIsRefused() = runBlocking {
        val q = opened()
        val gen = q.session()!!
        q.close()
        q.open(QueueOwner("ru", "u-2"))
        assertEquals(EnqueueResult.Closed, q.enqueue(action("late"), gen))
        assertTrue(q.actions.value.isEmpty())
        assertNull(storage.content)
        assertEquals(EnqueueResult.Queued, q.enqueue(action("fresh"), q.session()!!))
    }

    @Test
    fun sessionIsNullWhileClosed() = runBlocking {
        val q = queue()
        assertNull(q.session())
        q.open(owner)
        assertTrue(q.session() != null)
        q.close()
        assertNull(q.session())
    }

    @Test
    fun aRequestTimeoutIsTransientAndCounts() {
        assertEquals(SendOutcome.Transient(true), OfflineQueue.classify(ApiException(ApiErrorCode.UNKNOWN, 408)))
    }

    @Test
    fun a401WhileStillSignedInCountsAsAnAttemptAndDoesNotBlockOtherIncidents() = runBlocking {
        val q = opened(queue(attempts = 2, sessionActive = true))
        q.add(action("a1", "inc-a"))
        q.add(action("b1", "inc-b"))
        val s = Sender(mutableMapOf("a1" to ApiException(ApiErrorCode.UNAUTHENTICATED, 401)))
        val r = q.flush(s::send)
        assertEquals(listOf("b1"), s.sent)
        assertEquals(FlushResult.Done(sent = 1, remaining = 1), r)
        assertEquals(1, q.actions.value.single().attempts)
        q.flush(s::send) // second attempt reaches the cap and the action is dropped and reported
        assertTrue(q.actions.value.isEmpty())
        assertEquals(RejectReason.TOO_MANY_ATTEMPTS, q.rejections.value.single().reason)
    }

    @Test
    fun ifTheFileCannotBeDeletedOnCloseItIsOverwrittenEmpty() = runBlocking {
        val failing = object : dev.dozor.incidents.queue.QueueStorage {
            var content: String? = null
            override suspend fun read() = content
            override suspend fun write(text: String) { content = text }
            override suspend fun clear() { throw java.io.IOException("locked") }
        }
        val q = OfflineQueue(failing, { now })
        q.open(owner)
        q.add(action("k1"))
        q.close()
        val again = OfflineQueue(failing, { now })
        again.open(owner)
        assertTrue(again.actions.value.isEmpty())
    }

    @Test
    fun aMinimalHandWrittenV1FileLoads() = runBlocking {
        storage.content = """{"owner":{"region":"ru","userId":"u-1"},"actions":[{"key":"k1","incidentId":"inc-1","kind":"ACK","createdAtMillis":5}]}"""
        val q = opened()
        val a = q.actions.value.single()
        assertEquals("k1", a.key)
        assertEquals(0, a.attempts)
        assertNull(a.minutes)
        assertNull(a.text)
        assertTrue(q.rejections.value.isEmpty())
    }

    @Test
    fun oneUndecodableActionIsSkippedAndReportedOnceTheRestStay() = runBlocking {
        storage.content = """{"v":1,"owner":{"region":"ru","userId":"u-1"},"actions":[
            {"key":"k1","incidentId":"inc-1","kind":"ACK","createdAtMillis":5},
            {"key":"k2","incidentId":"inc-1","kind":"FUTURE_KIND","text":"my long note","createdAtMillis":6},
            {"key":"k3","incidentId":"inc-2","kind":"RESOLVE","createdAtMillis":7}]}"""
        val q = opened()
        assertEquals(listOf("k1", "k3"), q.actions.value.map { it.key })
        val r = q.rejections.value.single()
        assertEquals("my long note", r.noteText)
        assertEquals(RejectReason.INVALID, r.reason)
        assertTrue(storage.content!!.contains("k3") && !storage.content!!.contains("FUTURE_KIND")) // file rewritten without it
        val again = queue()
        again.open(owner)
        assertTrue(again.rejections.value.isEmpty()) // reported once
    }

    // ---- dropped on load ----

    @Test
    fun actionsDroppedOnLoadAreReported() = runBlocking {
        val file = """{"v":1,"owner":{"region":"ru","userId":"u-1"},"actions":[
            {"key":"k1","incidentId":"inc-1","kind":"ACK","createdAtMillis":1},
            {"key":"k1","incidentId":"inc-1","kind":"ACK","createdAtMillis":2},
            {"key":"","incidentId":"inc-1","kind":"ACK","createdAtMillis":3},
            {"key":"k4","incidentId":"inc-1","kind":"NOTE","text":"keep me","createdAtMillis":4}]}"""
        val store = InMemoryQueueStorage(file)
        val q = queue(max = 1, store = store)
        q.open(owner)
        assertEquals(listOf("k1"), q.actions.value.map { it.key })
        val reports = q.rejections.value
        assertEquals(3, reports.size) // duplicate, empty key, over the cap
        assertEquals(3, reports.map { it.key }.toSet().size)
        assertTrue(reports.any { it.noteText == "keep me" })
    }
}
