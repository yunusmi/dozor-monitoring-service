package dev.dozor.services

import dev.dozor.core.FakeTransport
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiJson
import dev.dozor.core.api.Region
import dev.dozor.core.company.CompanyRoutes
import dev.dozor.core.reply
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** M4 over HTTP: paths, the named company, the Idempotency-Key, the body, and how answers are read (T-396). */
class HttpServiceActionsTest {
    private val opened = "11111111-1111-4111-8111-111111111111"
    private val current = "22222222-2222-4222-8222-222222222222"
    private val agent = "agent:aaaaaaaa-0000-4000-8000-000000000001"

    private fun source(t: FakeTransport) = HttpServicesSource(
        ApiClient(
            config = { ApiConfig.forRegion(Region.EU) },
            transport = t,
            accessToken = { "acc-1" },
            // The person switched meanwhile: "the current company" is another one; every M4 call must still name [opened].
            company = { current },
        ),
    )

    @Test
    fun checksAreReadFromTheCompanyTheScreenWasOpenedIn() = runBlocking {
        val t = FakeTransport { reply(200, """[{"id":"c1","kind":"http","config":{"method":"GET","path":"/api"},"run_from":["$agent"],"env_ids":null}]""") }
        val list = source(t).checks(opened, "s1", "e1")
        assertEquals("GET /api", list.single().target)
        val r = t.requests.single()
        assertEquals("GET", r.method)
        assertTrue(r.url, r.url.endsWith("/api/v1/services/s1/checks?env=e1"))
        assertEquals(opened, r.headers[CompanyRoutes.HEADER])
        source(t).checks(opened, "s1", null)
        assertTrue(t.requests[1].url.endsWith("/api/v1/services/s1/checks"))
    }

    @Test
    fun silenceSendsTheContractBodyWithAKeyToTheOpenedCompany() = runBlocking {
        val t = FakeTransport { reply(201, "not json at all") } // a 2xx is success whatever the body says
        val plan = SilencePlan.make("s1", "Тишина с телефона (1 ч)", 1_800_000_000_000L)
        source(t).silence(opened, plan, "key-1")
        val r = t.requests.single()
        assertEquals("POST", r.method)
        assertTrue(r.url.endsWith("/api/v1/maintenance"))
        assertEquals(opened, r.headers[CompanyRoutes.HEADER])
        assertEquals("key-1", r.headers["Idempotency-Key"])
        val body = ApiJson.instance.parseToJsonElement(r.body ?: "").jsonObject
        assertEquals(setOf("title", "starts_at", "ends_at", "service_ids", "message", "suppress_alerts"), body.keys)
        assertEquals("\"Тишина с телефона (1 ч)\"", body["title"].toString())
    }

    @Test
    fun theOpenWindowIsReadForNow() = runBlocking {
        val now = 1_800_000_000_000L
        val t = FakeTransport {
            reply(200, """{"items":[{"starts_at":"2027-01-15T07:59:00Z","ends_at":"2027-01-15T09:00:00Z","service_ids":["s1"],"suppress_alerts":true,"repeat":null}],"next_cursor":null}""")
        }
        assertEquals(now + 3_600_000, source(t).silencedUntil(opened, "s1", now))
        val url = t.requests.single().url
        assertTrue(url, url.contains("/api/v1/maintenance?"))
        assertTrue(url, url.contains("from=2027-01-15T08%3A00%3A00Z") || url.contains("from=2027-01-15T08:00:00Z"))
        assertEquals(opened, t.requests.single().headers[CompanyRoutes.HEADER])
    }

    @Test
    fun runNowPostsWithAKeyAndReadsTheOutcomes() = runBlocking {
        val t = FakeTransport { reply(202, """{"runs":[{"agent_id":"a","outcome":"sent"},{"agent_id":"b","outcome":"not_connected"}]}""") }
        assertEquals(RunReport(1, 2), source(t).runCheck(opened, "c1", "key-2"))
        val r = t.requests.single()
        assertEquals("POST", r.method)
        assertTrue(r.url.endsWith("/api/v1/checks/c1/run"))
        assertEquals("key-2", r.headers["Idempotency-Key"])
        assertEquals(opened, r.headers[CompanyRoutes.HEADER])
    }

    @Test
    fun aRunAcceptedWithAnUnreadableBodyIsStillAccepted() = runBlocking {
        val t = FakeTransport { reply(202, "<html>") }
        assertEquals(RunReport(null, null), source(t).runCheck(opened, "c1", "k"))
    }

    @Test
    fun aRefusedRunKeepsItsStatusForTheScreen() = runBlocking {
        val t = FakeTransport { reply(409, """{"error":{"code":"invalid_state","message":"no agent"}}""") }
        try {
            source(t).runCheck(opened, "c1", "k")
            fail("must fail")
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.INVALID_STATE, e.code)
            assertTrue(ServiceDetailLogic.isRefusal(e))
        }
        val bad = FakeTransport { reply(503, "") }
        try {
            source(bad).runCheck(opened, "c1", "k")
            fail("must fail")
        } catch (e: ApiException) {
            assertNotEquals(true, ServiceDetailLogic.isRefusal(e)) // may have reached the agent
        }
    }

    @Test
    fun anIdThatIsNotPlainIsRefusedBeforeAnythingIsSent() = runBlocking {
        val t = FakeTransport { reply(200, "[]") }
        for (call in listOf<suspend () -> Unit>(
            { source(t).checks(opened, "../orgs", null) },
            { source(t).runCheck(opened, "c1/../x", "k") },
            { source(t).checks(opened, "", null) },
        )) {
            try {
                call()
                fail("must refuse")
            } catch (e: ApiException) {
                assertEquals(ApiErrorCode.VALIDATION_FAILED, e.code)
                assertTrue(ServiceDetailLogic.isRefusal(e))
            }
        }
        assertTrue(t.requests.isEmpty())
    }
}
