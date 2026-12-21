package dev.dozor.core.company

import dev.dozor.core.FakeTransport
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiPaths
import dev.dozor.core.api.Region
import dev.dozor.core.reply
import dev.dozor.oncall.HttpOnCallSource
import dev.dozor.services.HttpServicesSource
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** Every company call carries `X-Dozor-Org`; no account call does; a company call without a company is never sent. */
class CompanyHeaderTest {
    private var company: String? = "11111111-1111-4111-8111-111111111111"
    private var token = "acc-1"

    private fun client(t: FakeTransport, onUnauthorized: suspend (String?) -> Boolean = { false }) = ApiClient(
        config = { ApiConfig.forRegion(Region.EU) },
        transport = t,
        accessToken = { token },
        onUnauthorized = onUnauthorized,
        company = { company },
    )

    private fun FakeTransport.org(i: Int): String? = requests[i].headers[CompanyRoutes.HEADER]

    @Test
    fun companyCallsOfEveryTabCarryTheCurrentCompany() = runBlocking {
        val t = FakeTransport { r ->
            when {
                r.url.contains("/environments") -> reply(200, """[{"id":"e1","key":"production","name":"production"}]""")
                r.url.contains("/services/graph") -> reply(200, """{"nodes":[]}""")
                r.url.contains("/services") -> reply(200, """{"items":[]}""")
                r.url.contains("/schedules") -> reply(200, "[]")
                else -> reply(200, "{}")
            }
        }
        val api = client(t)
        val services = HttpServicesSource(api)
        services.environments()
        services.services("e1")
        HttpOnCallSource(api).schedules()
        assertEquals(4, t.requests.size)
        t.requests.indices.forEach { assertEquals(t.requests[it].url, company, t.org(it)) }
    }

    @Test
    fun accountCallsAndPathsThatNameTheCompanyCarryNoHeader() = runBlocking {
        val t = FakeTransport { r -> if (r.url.endsWith("/members")) reply(200, "[]") else reply(200, """{"items":[],"truncated":false}""") }
        val source = HttpCompanySource(client(t))
        source.companies()
        source.members("22222222-2222-4222-8222-222222222222")
        client(t).get(ApiPaths.ME, JsonElement.serializer())
        assertEquals(3, t.requests.size)
        t.requests.indices.forEach { assertNull(t.requests[it].url, t.org(it)) }
        assertTrue(t.requests[1].url.endsWith("/api/v1/orgs/22222222-2222-4222-8222-222222222222/members"))
    }

    @Test
    fun aCompanyCallWithoutACompanyIsRefusedBeforeAnythingIsSent() = runBlocking {
        company = null
        val t = FakeTransport { reply(200, "[]") }
        try {
            HttpOnCallSource(client(t)).schedules()
            fail("must refuse")
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.VALIDATION_FAILED, e.code)
            assertEquals("header.X-Dozor-Org", e.field)
        }
        assertTrue(t.requests.isEmpty())
        // account routes still work without a company (sign-in, /me, /me/orgs)
        HttpCompanySource(client(FakeTransport { reply(200, """{"items":[]}""") })).companies()
        Unit
    }

    @Test
    fun aClientThatNamesNoCompany_theAlertTokenClient_sendsAndNamesNothing() = runBlocking {
        // An action token carries its company; the server takes it from the token. That client has no company provider.
        val t = FakeTransport { reply(204) }
        val tokenClient = ApiClient(config = { ApiConfig.forRegion(Region.EU) }, transport = t, accessToken = { "dz_ack_x" })
        tokenClient.postEmptyUnit(ApiPaths.incident("i1", "/resolve"))
        assertEquals(1, t.requests.size)
        assertFalse(t.requests[0].headers.containsKey(CompanyRoutes.HEADER))
    }

    @Test
    fun aCompanyIdThatCouldBreakTheHeaderIsRefused() = runBlocking {
        for (bad in listOf("", "a b", "x\r\nX-Evil: 1", "a".repeat(65), "../x")) {
            company = bad
            val t = FakeTransport { reply(200, "[]") }
            try {
                HttpOnCallSource(client(t)).schedules()
                fail("must refuse '$bad'")
            } catch (e: ApiException) {
                assertEquals(ApiErrorCode.VALIDATION_FAILED, e.code)
            }
            assertTrue(t.requests.isEmpty())
        }
    }

    @Test
    fun theCompanyIsReadOnceSoTheResendAfterARefreshKeepsIt() = runBlocking {
        var calls = 0
        val t = FakeTransport { if (++calls == 1) reply(401, """{"error":{"code":"unauthenticated"}}""") else reply(200, "[]") }
        val api = client(t, onUnauthorized = {
            // the person switches company while the token is refreshed: the request in flight keeps the company it started with
            company = "22222222-2222-4222-8222-222222222222"
            token = "acc-2"
            true
        })
        HttpOnCallSource(api).schedules()
        assertEquals(2, t.requests.size)
        assertEquals("11111111-1111-4111-8111-111111111111", t.org(0))
        assertEquals("11111111-1111-4111-8111-111111111111", t.org(1))
        assertEquals("Bearer acc-2", t.requests[1].headers["Authorization"])
    }

    @Test
    fun aBoundClientSendsItsOwnCompanyWhateverIsCurrent() = runBlocking {
        val t = FakeTransport { reply(200, "[]") }
        val api = client(t)
        val bound = api.forCompany("33333333-3333-4333-8333-333333333333")
        HttpOnCallSource(bound).schedules()
        company = null
        HttpOnCallSource(bound).schedules()
        assertEquals("33333333-3333-4333-8333-333333333333", t.org(0))
        assertEquals("33333333-3333-4333-8333-333333333333", t.org(1))
        // the bound client still refreshes and authenticates like the root one
        assertEquals("Bearer acc-1", t.requests[0].headers["Authorization"])
        assertFalse(t.requests[0].headers.containsKey("Idempotency-Key"))
    }
}
