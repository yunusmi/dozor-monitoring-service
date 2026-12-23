package dev.dozor.incidents

import dev.dozor.core.FakeTransport
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiJson
import dev.dozor.core.api.HttpResponse
import dev.dozor.core.api.Region
import dev.dozor.core.api.TransportException
import dev.dozor.core.company.CompanyRole
import dev.dozor.core.company.CompanyRoutes
import dev.dozor.core.company.EnvScope
import dev.dozor.core.reply
import dev.dozor.incidents.queue.OfflineQueue
import dev.dozor.incidents.queue.QueueOwner
import dev.dozor.services.ChartWindow
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** T-398: the status-page update of D4 (rules, the frozen retry, the wire, never queued) and the D4 sparkline rules. */
class StatusPageTest {
    private fun incident(status: IncidentStatus, manual: Boolean = false, root: String? = "c-1", resolvedAt: Long? = null) =
        Incident("i-1", 1, Severity.CRITICAL, status, "t", 0L, null, null, resolvedAt, false, null, manual = manual, envId = "e-1", rootCheckId = root)

    // ---- the message ----

    @Test
    fun theMessageIsTrimmedNormalisedAndBounded() {
        assertEquals(StatusMessage.Ok("a\nb\n\tc"), StatusPageRules.check("  a\r\nb\rc".replace("c", "\tc") + "  "))
        assertEquals(StatusMessage.Empty, StatusPageRules.check(""))
        assertEquals(StatusMessage.Empty, StatusPageRules.check(" \n\t "))
        val max = "x".repeat(StatusPageRules.MAX_MESSAGE)
        assertEquals(StatusMessage.Ok(max), StatusPageRules.check(max))
        assertEquals(StatusMessage.Ok(max), StatusPageRules.check("  $max  ")) // the spaces around do not count
        assertEquals(StatusMessage.TooLong, StatusPageRules.check(max + "x"))
    }

    @Test
    fun controlAndInvisibleCharactersAreRefused() {
        for (bad in listOf("a\u0000b", "a\u0007", "a\u007f", "a\u0085b", "a\u200bb", "a\u200fb", "a\u2028b", "a\u202eb", "a\u2066b", "\ufeffa")) {
            assertEquals(bad.map { it.code.toString(16) }.toString(), StatusMessage.Forbidden, StatusPageRules.check(bad))
        }
        assertEquals(StatusMessage.Ok("Оплата картой: частичный сбой \uD83D\uDE80"), StatusPageRules.check("Оплата картой: частичный сбой \uD83D\uDE80"))
    }

    @Test
    fun offeredOnlyForAnOpenIncidentWithAFreshAnswer() {
        assertTrue(StatusPageRules.offered(incident(IncidentStatus.TRIGGERED), partial = false, lastError = null))
        assertTrue(StatusPageRules.offered(incident(IncidentStatus.ACKNOWLEDGED), partial = false, lastError = null))
        // an answered error is not "offline": the server can be reached
        assertTrue(StatusPageRules.offered(incident(IncidentStatus.TRIGGERED), partial = false, lastError = ApiErrorCode.INTERNAL))
        assertFalse(StatusPageRules.offered(incident(IncidentStatus.RESOLVED), partial = false, lastError = null))
        // T-397: the offline stand-in, or a refresh that found no connection
        assertFalse(StatusPageRules.offered(incident(IncidentStatus.TRIGGERED), partial = true, lastError = ApiErrorCode.NETWORK))
        assertFalse(StatusPageRules.offered(incident(IncidentStatus.TRIGGERED), partial = false, lastError = ApiErrorCode.NETWORK))
        assertFalse(StatusPageRules.offered(incident(IncidentStatus.TRIGGERED), partial = false, lastError = ApiErrorCode.TIMEOUT))
    }

    @Test
    fun permittedForEngineerAndAboveWithEveryEnvironmentOnly() {
        for (role in listOf(CompanyRole.OWNER, CompanyRole.ADMIN, CompanyRole.ENGINEER)) {
            assertTrue(role.toString(), StatusPageRules.permitted(role, EnvScope.All))
            assertFalse(role.toString(), StatusPageRules.permitted(role, EnvScope.Only(setOf("e-1"))))
            assertFalse(role.toString(), StatusPageRules.permitted(role, EnvScope.Only(emptySet())))
            assertFalse(role.toString(), StatusPageRules.permitted(role, EnvScope.Unknown))
        }
        assertFalse(StatusPageRules.permitted(CompanyRole.VIEWER, EnvScope.All))
        assertFalse(StatusPageRules.permitted(CompanyRole.UNKNOWN, EnvScope.All))
    }

    // ---- the frozen retry ----

    @Test
    fun aRetryOfTheSameUpdateKeepsItsKeyAnyChangeGetsANewOne() {
        var n = 0
        val key = { "k-${++n}" }
        val first = StatusPageLogic.attempt(null, "i-1", StatusPageState.IDENTIFIED, "msg", key)
        assertEquals("k-1", first.key)
        assertSame(first, StatusPageLogic.attempt(first, "i-1", StatusPageState.IDENTIFIED, "msg", key))
        assertEquals("k-2", StatusPageLogic.attempt(first, "i-1", StatusPageState.MONITORING, "msg", key).key)
        assertEquals("k-3", StatusPageLogic.attempt(first, "i-1", StatusPageState.IDENTIFIED, "msg!", key).key)
        assertEquals("k-4", StatusPageLogic.attempt(first, "i-2", StatusPageState.IDENTIFIED, "msg", key).key)
    }

    @Test
    fun onlyAnAnsweredNoIsARefusal() {
        assertEquals(StatusOutcome.Refused(ApiErrorCode.FORBIDDEN), StatusPageLogic.outcomeOf(ApiException(ApiErrorCode.FORBIDDEN, 403)))
        assertEquals(StatusOutcome.Refused(ApiErrorCode.VALIDATION_FAILED), StatusPageLogic.outcomeOf(ApiException(ApiErrorCode.VALIDATION_FAILED, 0)))
        assertEquals(StatusOutcome.Refused(ApiErrorCode.UNSUPPORTED), StatusPageLogic.outcomeOf(ApiException(ApiErrorCode.UNSUPPORTED, 422)))
        for (e in listOf(
            ApiException(ApiErrorCode.NETWORK), ApiException(ApiErrorCode.TIMEOUT), ApiException(ApiErrorCode.INTERNAL, 500),
            ApiException(ApiErrorCode.UNKNOWN, 408), ApiException(ApiErrorCode.IDEMPOTENCY_IN_PROGRESS, 409),
        )) {
            assertTrue(e.code.toString(), StatusPageLogic.outcomeOf(e) is StatusOutcome.Unknown)
        }
    }

    @Test
    fun theDraftIsClearedOnlyWhenPublishedAndTheAttemptKeptOnlyWithoutAnAnswer() {
        val attempt = PendingStatus("i-1", StatusPageState.MONITORING, "msg", "k")
        val started = IncidentChartLogic.startedStatus(IncidentDetailState(statusDraft = "msg", statusState = StatusPageState.MONITORING), attempt)
        assertTrue(started.statusBusy)

        val ok = IncidentChartLogic.finishedStatus(started, StatusOutcome.Published, attempt)
        assertEquals("", ok.statusDraft)
        assertEquals(StatusPageState.INVESTIGATING, ok.statusState)
        assertNull(ok.pendingStatus)
        assertFalse(ok.statusBusy)

        val no = IncidentChartLogic.finishedStatus(started, StatusOutcome.Refused(ApiErrorCode.FORBIDDEN), attempt)
        assertEquals("msg", no.statusDraft)
        assertNull(no.pendingStatus)

        val maybe = IncidentChartLogic.finishedStatus(started, StatusOutcome.Unknown(ApiErrorCode.NETWORK), attempt)
        assertEquals("msg", maybe.statusDraft)
        assertEquals(StatusPageState.MONITORING, maybe.statusState)
        assertSame(attempt, maybe.pendingStatus)
    }

    @Test
    fun theMessageIsNeverPrinted() {
        assertFalse(StatusPageBody("identified", "secret words").toString().contains("secret"))
        assertFalse(PendingStatus("i", StatusPageState.IDENTIFIED, "secret words", "k").toString().contains("secret"))
    }

    // ---- the sparkline ----

    @Test
    fun theSparklineIsOfTheRootCheckAndNeverOfAManualIncident() {
        assertEquals("c-1", IncidentChartLogic.checkOf(incident(IncidentStatus.TRIGGERED)))
        assertNull(IncidentChartLogic.checkOf(incident(IncidentStatus.TRIGGERED, manual = true)))
        assertNull(IncidentChartLogic.checkOf(incident(IncidentStatus.TRIGGERED, root = null)))
        assertNull(IncidentChartLogic.checkOf(incident(IncidentStatus.TRIGGERED, root = " ")))
    }

    @Test
    fun theWindowEndsNowWhileOpenAndAtTheResolutionOnceResolved() {
        val now = 1_800_000_000_000L
        assertEquals(now, IncidentChartLogic.windowOf(incident(IncidentStatus.TRIGGERED), now).endMillis)
        assertEquals(now - 600_000, IncidentChartLogic.windowOf(incident(IncidentStatus.RESOLVED, resolvedAt = now - 600_000), now).endMillis)
        // a resolution "in the future" (skewed phone clock) or missing: now
        assertEquals(now, IncidentChartLogic.windowOf(incident(IncidentStatus.RESOLVED, resolvedAt = now + 60_000), now).endMillis)
        assertEquals(now, IncidentChartLogic.windowOf(incident(IncidentStatus.RESOLVED, resolvedAt = null), now).endMillis)
    }

    @Test
    fun aResolvedIncidentsSparklineIsReadOnce() {
        val w = ChartWindow.sparkline(1_800_000_000_000L)
        val shown = SparkState("c-1", w, emptyList())
        assertFalse(IncidentChartLogic.needsRead(shown, "c-1", w, resolved = true))
        assertTrue(IncidentChartLogic.needsRead(shown, "c-2", w, resolved = true))
        assertTrue(IncidentChartLogic.needsRead(null, "c-1", w, resolved = true))
        assertTrue(IncidentChartLogic.needsRead(shown, "c-1", w, resolved = false))
    }

    @Test
    fun theRootCheckAndEnvironmentAreReadFromTheWire() {
        val d = ApiJson.instance.decodeFromString(
            ApiIncidentDetail.serializer(),
            """{"id":"i-1","number":3,"env_id":"e-1","root_check_id":"c-9","root_service_id":"s-1","events":[],"alerts":[]}""",
        ).toDomain()
        assertEquals("c-9", d.incident.rootCheckId)
        assertEquals("e-1", d.incident.envId)
        val older = ApiJson.instance.decodeFromString(ApiIncident.serializer(), """{"id":"i-1","number":3}""").toDomain()
        assertNull(older.rootCheckId)
    }

    // ---- over HTTP, through the repository ----

    private val companyA = "11111111-1111-4111-8111-111111111111"
    private var online = true
    private var answer: () -> HttpResponse = { HttpResponse(201, emptyMap(), "not json") }
    private val transport = FakeTransport { r ->
        if (!online) throw TransportException(TransportException.Kind.NETWORK)
        if (r.method == "GET") reply(200, """{"points":[]}""") else answer()
    }
    private val api = ApiClient(config = { ApiConfig.forRegion(Region.RU) }, transport = transport, accessToken = { "acc" }, company = { companyA })
    private val queue = OfflineQueue(InMemoryQueueStorage(), { 0L })
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val repo = IncidentsRepository(HttpIncidentsSource(api), queue, scope, { 0L }, { "unused" }, company = { companyA })

    @After
    fun stop() {
        scope.cancel()
    }

    @Test
    fun publishSendsExactlyTheContractBodyWithTheKeyToTheCurrentCompany() = runBlocking {
        queue.open(QueueOwner("ru", "u-1"))
        val outcome = repo.publishStatus(PendingStatus("i-1", StatusPageState.IDENTIFIED, "Оплата картой", "key-7"))
        assertEquals(StatusOutcome.Published, outcome) // a 2xx with a body the app does not read is success
        val r = transport.requests.single()
        assertEquals("POST", r.method)
        assertTrue(r.url, r.url.endsWith("/api/v1/incidents/i-1/status-page"))
        assertEquals("key-7", r.headers["Idempotency-Key"])
        assertEquals(companyA, r.headers[CompanyRoutes.HEADER])
        val body = ApiJson.instance.parseToJsonElement(r.body ?: "").jsonObject
        assertEquals(setOf("state", "message"), body.keys)
        assertEquals("identified", body["state"]?.jsonPrimitive?.content)
        assertEquals("Оплата картой", body["message"]?.jsonPrimitive?.content)
    }

    @Test
    fun withoutAConnectionNothingIsQueuedAndTheOutcomeIsUnknown() = runBlocking {
        queue.open(QueueOwner("ru", "u-1"))
        online = false
        val outcome = repo.publishStatus(PendingStatus("i-1", StatusPageState.IDENTIFIED, "m", "key-8"))
        assertTrue(outcome is StatusOutcome.Unknown)
        assertTrue(queue.actions.value.isEmpty())
    }

    @Test
    fun aServerRefusalIsReturnedAsSuch() = runBlocking {
        answer = { reply(403, """{"error":{"code":"forbidden","message":"no"}}""") }
        assertEquals(StatusOutcome.Refused(ApiErrorCode.FORBIDDEN), repo.publishStatus(PendingStatus("i-1", StatusPageState.IDENTIFIED, "m", "k")))
        answer = { reply(503, """{"error":{"code":"unavailable","message":"later"}}""") }
        assertTrue(repo.publishStatus(PendingStatus("i-1", StatusPageState.IDENTIFIED, "m", "k")) is StatusOutcome.Unknown)
    }

    @Test
    fun aMalformedIncidentIdSendsNothing() = runBlocking {
        assertEquals(StatusOutcome.Refused(ApiErrorCode.VALIDATION_FAILED), repo.publishStatus(PendingStatus("../x", StatusPageState.IDENTIFIED, "m", "k")))
        assertTrue(transport.requests.isEmpty())
    }

    @Test
    fun aSourceWithoutTheCallNeverLooksPublished() = runBlocking {
        val bare = object : IncidentsSource {
            override suspend fun list(filter: IncidentFilter, userId: String, cursor: String?) = IncidentPage(emptyList(), null)
            override suspend fun get(id: String, org: String?): IncidentDetail = throw ApiException(ApiErrorCode.NOT_FOUND, 404)
            override suspend fun send(action: dev.dozor.incidents.queue.QueuedAction) = Unit
        }
        val r = IncidentsRepository(bare, queue, scope, { 0L }, { "k" })
        assertEquals(StatusOutcome.Refused(ApiErrorCode.UNSUPPORTED), r.publishStatus(PendingStatus("i-1", StatusPageState.IDENTIFIED, "m", "k")))
        assertTrue(r.results("c-1", "e-1", ChartWindow.sparkline(0)).isEmpty())
    }

    @Test
    fun theSparklineReadsTheMinutesOfTheRootCheck() = runBlocking {
        val w = ChartWindow.sparkline(1_800_000_000_000L)
        repo.results("c-1", "e-1", w)
        val r = transport.requests.single()
        assertTrue(r.url, r.url.contains("/api/v1/checks/c-1/results?") && r.url.contains("step=1m") && r.url.contains("env=e-1"))
    }
}
