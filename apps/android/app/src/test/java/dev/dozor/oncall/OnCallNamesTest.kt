package dev.dozor.oncall

import dev.dozor.core.FakeTransport
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.Region
import dev.dozor.core.company.CompanyRoutes
import dev.dozor.core.company.HttpCompanySource
import dev.dozor.core.company.MemberDirectory
import dev.dozor.core.reply
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** T-394: the live on-call source names people from the member list of the current company ("Марк Лебедев", not "Участник abcd"). */
class OnCallNamesTest {

    @Test
    fun namesComeFromTheMembersOfTheCurrentCompany() = runBlocking {
        val t = FakeTransport {
            reply(200, """[{"user_id":"u-2","email":"mark@x.test","name":"Марк Лебедев","role":"engineer"},{"user_id":"u-3","email":"igor@x.test","name":null}]""")
        }
        val api = ApiClient(config = { ApiConfig.forRegion(Region.RU) }, transport = t, accessToken = { "acc" }, company = { "c0ffee" })
        val directory = MemberDirectory(HttpCompanySource(api), { "c0ffee" })
        val names = HttpOnCallSource(api, directory::names).names()
        assertEquals(mapOf("u-2" to "Марк Лебедев", "u-3" to "igor@x.test"), names)
        assertTrue(t.requests.single().url.endsWith("/api/v1/orgs/c0ffee/members"))
        assertNull(t.requests.single().headers[CompanyRoutes.HEADER]) // the path names the company
    }

    @Test
    fun withoutADirectoryThereAreNoNamesAndNoCall() = runBlocking {
        val t = FakeTransport { reply(200, "[]") }
        val api = ApiClient(config = { ApiConfig.forRegion(Region.RU) }, transport = t)
        assertTrue(HttpOnCallSource(api).names().isEmpty())
        assertTrue(t.requests.isEmpty())
    }

    @Test
    fun aFailedMemberReadIsNoNamesNotAFailedTab() = runBlocking {
        val t = FakeTransport { reply(403, """{"error":{"code":"forbidden"}}""") }
        val api = ApiClient(config = { ApiConfig.forRegion(Region.RU) }, transport = t, accessToken = { "acc" })
        val directory = MemberDirectory(HttpCompanySource(api), { "c0ffee" })
        assertTrue(HttpOnCallSource(api, directory::names).names().isEmpty())
    }
}
