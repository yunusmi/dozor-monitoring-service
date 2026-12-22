package dev.dozor.incidents

import dev.dozor.core.FakeTransport
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.HttpResponse
import dev.dozor.core.api.Region
import dev.dozor.core.api.TransportException
import dev.dozor.core.company.CompanyRoutes
import dev.dozor.core.reply
import dev.dozor.incidents.queue.FlushResult
import dev.dozor.incidents.queue.OfflineQueue
import dev.dozor.incidents.queue.QueueOwner
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** T-394: an incident action belongs to the company it was taken in, also when it waits in the offline queue across a switch. */
class CompanyScopeTest {
    private val companyA = "11111111-1111-4111-8111-111111111111"
    private val companyB = "22222222-2222-4222-8222-222222222222"
    private var current: String? = companyA
    private var online = true
    private var now = 1_700_000_000_000L
    private val transport = FakeTransport { r ->
        if (!online) throw TransportException(TransportException.Kind.NETWORK)
        if (r.method == "GET") reply(200, """{"items":[]}""") else HttpResponse(204, emptyMap(), "")
    }
    private val api = ApiClient(
        config = { ApiConfig.forRegion(Region.RU) },
        transport = transport,
        accessToken = { "acc" },
        company = { current },
    )
    private val storage = InMemoryQueueStorage()
    private val queue = OfflineQueue(storage, { now })
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private var keys = 0
    private val repo = IncidentsRepository(
        HttpIncidentsSource(api), queue, scope, { now }, { "key-${++keys}" }, retryStartMillis = 3_600_000, company = { current },
    )

    @After
    fun stop() {
        scope.cancel()
    }

    private fun open() = runBlocking { queue.open(QueueOwner("ru", "u-1")) }

    private fun orgOf(i: Int): String? = transport.requests[i].headers[CompanyRoutes.HEADER]

    @Test
    fun anOnlineActionGoesToTheCurrentCompany() = runBlocking {
        open()
        assertEquals(ActionOutcome.Sent, repo.perform(IncidentAction.ACK, "inc-1"))
        assertEquals(companyA, orgOf(0))
    }

    @Test
    fun aQueuedActionIsSentToItsOwnCompanyAfterASwitch() = runBlocking {
        open()
        online = false
        assertEquals(ActionOutcome.Queued, repo.perform(IncidentAction.NOTE, "inc-1", text = "checking the gateway"))
        assertEquals(companyA, queue.actions.value.single().org)
        // the person switches to company B, then the connection comes back
        current = companyB
        online = true
        val before = transport.requests.size
        assertEquals(FlushResult.Done(sent = 1, remaining = 0), repo.flushNow())
        assertEquals(companyA, orgOf(before))
        assertTrue(transport.requests[before].url.endsWith("/api/v1/incidents/inc-1/notes"))
        // and a list read now is B's
        repo.list(IncidentFilter.ALL, "u-1", null)
        assertEquals(companyB, orgOf(before + 1))
    }

    @Test
    fun theCompanyOfAQueuedActionSurvivesARestart() = runBlocking {
        open()
        online = false
        repo.perform(IncidentAction.ACK, "inc-2")
        val again = OfflineQueue(InMemoryQueueStorage(storage.content), { now })
        again.open(QueueOwner("ru", "u-1"))
        assertEquals(companyA, again.actions.value.single().org)
    }

    @Test
    fun anActionFromAFileWrittenBeforeT394GoesToTheCurrentCompany() = runBlocking {
        val legacy = """{"v":1,"owner":{"region":"ru","userId":"u-1"},"actions":[
            {"key":"k-old","incidentId":"inc-3","kind":"ACK","createdAtMillis":${now - 1_000},"attempts":0}]}"""
        storage.content = legacy
        open()
        val action = queue.actions.value.single()
        assertNull(action.org)
        current = companyB
        assertEquals(FlushResult.Done(sent = 1, remaining = 0), repo.flushNow())
        assertEquals(companyB, orgOf(0))
    }

    @Test
    fun anOldActionWaitsWhileTheCompanyIsNotKnownYetInsteadOfBeingDropped() = runBlocking {
        storage.content = """{"v":1,"owner":{"region":"ru","userId":"u-1"},"actions":[
            {"key":"k-old","incidentId":"inc-3","kind":"ACK","createdAtMillis":${now - 1_000}}]}"""
        current = null // just after a start: /me/orgs has not answered yet
        open()
        assertEquals(FlushResult.Done(sent = 0, remaining = 1), repo.flushNow())
        assertTrue(transport.requests.isEmpty())
        assertEquals(0, queue.actions.value.single().attempts)
        assertTrue(queue.rejections.value.isEmpty())
        current = companyA
        assertEquals(FlushResult.Done(sent = 1, remaining = 0), repo.flushNow())
        assertEquals(companyA, orgOf(0))
    }

    @Test
    fun aQueuedActionWithABrokenCompanyIsRefusedNotSentElsewhere() = runBlocking {
        val broken = """{"v":1,"owner":{"region":"ru","userId":"u-1"},"actions":[
            {"key":"k-bad","incidentId":"inc-4","kind":"ACK","createdAtMillis":${now - 1_000},"org":"a b\r\nX: 1"}]}"""
        storage.content = broken
        open()
        repo.flushNow()
        assertTrue(transport.requests.isEmpty())
        assertTrue(queue.actions.value.isEmpty())
        assertEquals("k-bad", queue.rejections.value.single().key)
    }

    // ---- T-415: an alert names its company; a press before the company is known waits instead of being refused ----

    @Test
    fun anActionWithTheCompanyOfItsPageGoesThereNotToTheCurrentOne() = runBlocking {
        open()
        assertEquals(ActionOutcome.Sent, repo.perform(IncidentAction.ACK, "inc-1", org = companyB))
        assertEquals(companyB, orgOf(0))
        // the current company is not touched: the next screen call is still A's
        repo.list(IncidentFilter.ALL, "u-1", null)
        assertEquals(companyA, orgOf(1))
    }

    @Test
    fun anOfflineActionKeepsTheCompanyOfItsPage() = runBlocking {
        open()
        online = false
        assertEquals(ActionOutcome.Queued, repo.perform(IncidentAction.SNOOZE, "inc-1", minutes = 10, org = companyB))
        assertEquals(companyB, queue.actions.value.single().org)
        online = true
        assertEquals(FlushResult.Done(sent = 1, remaining = 0), repo.flushNow())
        assertEquals(companyB, transport.requests.last().headers[CompanyRoutes.HEADER])
    }

    @Test
    fun theIncidentIsReadInTheCompanyOfThePage() = runBlocking {
        open()
        // the fake answers every GET with an empty list, so the detail does not decode: only the header matters here
        runCatching { repo.get("inc-1", org = companyB) }
        assertEquals(companyB, orgOf(0))
        runCatching { repo.get("inc-1") }
        assertEquals(companyA, orgOf(1))
    }

    @Test
    fun aPressBeforeTheCompanyIsKnownIsQueuedNotRefused() = runBlocking {
        open()
        current = null // a cold start: /me/orgs has not answered yet, and the page names no company (a server before T-415)
        for (kind in listOf(IncidentAction.ACK, IncidentAction.ESCALATE)) {
            assertEquals("$kind", ActionOutcome.Queued, repo.perform(kind, "inc-$kind", expectLevel = 1))
        }
        assertTrue(transport.requests.isEmpty())
        assertTrue(queue.rejections.value.isEmpty())
        assertEquals(listOf<String?>(null, null), queue.actions.value.map { it.org })
        // it waits like for a connection: not counted as an attempt
        assertEquals(FlushResult.Done(sent = 0, remaining = 2), repo.flushNow())
        assertTrue(transport.requests.isEmpty())
        assertEquals(listOf(0, 0), queue.actions.value.map { it.attempts })
        // the company is known: they go out there
        current = companyA
        assertEquals(FlushResult.Done(sent = 2, remaining = 0), repo.flushNow())
        assertEquals(listOf<String?>(companyA, companyA), transport.requests.map { it.headers[CompanyRoutes.HEADER] })
    }

    @Test
    fun aPressOnAPageThatNamesItsCompanyDoesNotWaitForTheList() = runBlocking {
        open()
        current = null
        assertEquals(ActionOutcome.Sent, repo.perform(IncidentAction.ACK, "inc-1", org = companyB))
        assertEquals(companyB, orgOf(0))
        assertTrue(queue.actions.value.isEmpty())
    }

    @Test
    fun aBrokenCompanyIsRefusedAndNeverSentElsewhere() = runBlocking {
        open()
        val outcome = repo.perform(IncidentAction.ACK, "inc-1", org = "a b\r\nX: 1")
        assertTrue("$outcome", outcome is ActionOutcome.Rejected)
        assertTrue(transport.requests.isEmpty())
        assertTrue(queue.actions.value.isEmpty())
    }

    @Test
    fun theRowNamesWhoTookAnIncidentWhenItIsSomeoneElse() {
        fun inc(status: IncidentStatus, by: String?) = Incident(
            id = "i", number = 1, severity = Severity.CRITICAL, status = status, title = "t", startedAtMillis = null,
            ackedAtMillis = null, ackedBy = by, resolvedAtMillis = null, escalated = false, escalateAtMillis = null,
        )
        val names = mapOf("u-2" to "Boris L.", "u-3" to "  ")
        assertEquals("Boris L.", IncidentPeople.takenBy(inc(IncidentStatus.ACKNOWLEDGED, "u-2"), "u-1", names))
        assertNull(IncidentPeople.takenBy(inc(IncidentStatus.ACKNOWLEDGED, "u-1"), "u-1", names)) // me: "you are on it"
        assertNull(IncidentPeople.takenBy(inc(IncidentStatus.ACKNOWLEDGED, "u-9"), "u-1", names)) // unknown: "taken"
        assertNull(IncidentPeople.takenBy(inc(IncidentStatus.ACKNOWLEDGED, "u-3"), "u-1", names)) // blank name: "taken"
        assertNull(IncidentPeople.takenBy(inc(IncidentStatus.ACKNOWLEDGED, null), "u-1", names))
        assertNull(IncidentPeople.takenBy(inc(IncidentStatus.TRIGGERED, "u-2"), "u-1", names))
        assertNull(IncidentPeople.takenBy(inc(IncidentStatus.RESOLVED, "u-2"), "u-1", names))
    }
}
