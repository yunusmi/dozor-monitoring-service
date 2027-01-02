package dev.dozor.core.company

import dev.dozor.core.FakeTransport
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiJson
import dev.dozor.core.api.Region
import dev.dozor.core.reply
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** `GET /me/orgs` and `GET /orgs/{org}/members` as read by the app: tolerant, bounded, and nothing unusable reaches a header. */
class CompanyMappingTest {
    private fun orgs(json: String) = ApiJson.instance.decodeFromString(ApiMeOrgs.serializer(), json).toDomain()

    private fun org(id: String, name: String = "N", role: String = "engineer") =
        """{"id":"$id","name":"$name","slug":"s-$id","timezone":"Europe/Moscow","role":"$role","env_scope":null,"environments":[],"extra":1}"""

    @Test
    fun theContractShapeIsReadWithUnknownKeysAndRoles() {
        val list = orgs("""{"items":[${org("a1", "Acme", "owner")},${org("b2", "CompanyApp", "auditor")}],"truncated":false,"more":true}""")
        assertEquals(listOf("a1", "b2"), list.items.map { it.id })
        assertEquals(CompanyRole.OWNER, list.items[0].role)
        assertEquals(CompanyRole.UNKNOWN, list.items[1].role) // a role of a newer server is not mistaken for one this release knows
        assertEquals("Acme", list.items[0].label)
        assertFalse(list.truncated)
    }

    @Test
    fun entriesWithoutAUsableIdOrRepeatedAreDropped() {
        val list = orgs(
            """{"items":[{"name":"no id"},${org("", "empty")},${org("a b", "space")},${org("a1", "first")},${org("A1", "repeat")},${org("c3")}]}""",
        )
        assertEquals(listOf("a1", "c3"), list.items.map { it.id })
        assertEquals("first", list.items[0].name)
    }

    @Test
    fun anEmptyNameFallsBackToTheSlug() {
        assertEquals("s-a1", orgs("""{"items":[${org("a1", "  ")}]}""").items.single().label)
        assertTrue(orgs("{}").items.isEmpty())
    }

    @Test
    fun theListIsCutAtTheContractLimit() {
        val exactly = (1..MAX_ME_ORGS).joinToString(",") { org("o$it") }
        assertEquals(MAX_ME_ORGS, orgs("""{"items":[$exactly],"truncated":false}""").items.size)
        assertFalse(orgs("""{"items":[$exactly],"truncated":false}""").truncated)
        val over = (1..MAX_ME_ORGS + 1).joinToString(",") { org("o$it") }
        val cut = orgs("""{"items":[$over],"truncated":false}""")
        assertEquals(MAX_ME_ORGS, cut.items.size)
        assertTrue(cut.truncated)
        assertTrue(orgs("""{"items":[${org("a1")}],"truncated":true}""").truncated)
    }

    @Test
    fun membersAreNamedByNameElseEmailAndBounded() = runBlocking {
        val body = """[{"user_id":"u-1","email":"a@x.test","name":"Anna K.","role":"owner","env_scope":null,"teams":[]},
            {"user_id":"u-2","email":"b@x.test","name":null},{"user_id":"u-3","email":"c@x.test","name":"   "},{"email":"no-id@x.test"}]"""
        val api = ApiClient(config = { ApiConfig.forRegion(Region.EU) }, transport = FakeTransport { reply(200, body) })
        val members = HttpCompanySource(api).members("a1")
        assertEquals(listOf("u-1", "u-2", "u-3"), members.map { it.userId })
        assertEquals(listOf("Anna K.", "b@x.test", "c@x.test"), members.map { it.displayName })
        assertFalse(members.first().toString().contains("Anna")) // no personal data in a stray log line

        val many = (1..MAX_MEMBERS + 5).joinToString(",", "[", "]") { """{"user_id":"u$it","email":"e$it@x.test"}""" }
        val big = ApiClient(config = { ApiConfig.forRegion(Region.EU) }, transport = FakeTransport { reply(200, many) })
        assertEquals(MAX_MEMBERS, HttpCompanySource(big).members("a1").size)
    }

    @Test
    fun aMalformedAnswerIsAnErrorNotAnEmptyList() = runBlocking {
        val api = ApiClient(config = { ApiConfig.forRegion(Region.EU) }, transport = FakeTransport { reply(200, "[1,2]") })
        try {
            HttpCompanySource(api).companies()
            fail("must fail")
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.MALFORMED_RESPONSE, e.code)
        }
    }

    @Test
    fun aCompanyIdThatIsNotAPlainIdNeverReachesTheMembersPath() = runBlocking {
        val t = FakeTransport { reply(200, "[]") }
        try {
            HttpCompanySource(ApiClient(config = { ApiConfig.forRegion(Region.EU) }, transport = t)).members("../me")
            fail("must refuse")
        } catch (e: IllegalArgumentException) {
            assertTrue(t.requests.isEmpty())
        }
    }
}
