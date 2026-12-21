package dev.dozor.core.company

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Names of the current company only, cached per company, never an error. */
class MemberDirectoryTest {
    private val asked = ArrayList<String>()
    private var failWith: ApiException? = null
    private val people = mapOf(
        "a1" to listOf(CompanyMember("u-1", "Anna K.", "anna@a.test"), CompanyMember("u-2", null, "boris@a.test")),
        "b2" to listOf(CompanyMember("u-7", "Igor S.", "igor@b.test")),
    )
    private val source = object : CompanySource {
        override suspend fun companies(): CompanyList = CompanyList(emptyList(), false)
        override suspend fun members(companyId: String): List<CompanyMember> {
            asked += companyId
            failWith?.let { throw it }
            return people[companyId].orEmpty()
        }
    }
    private var current: String? = "a1"
    private var now = 0L
    private val directory = MemberDirectory(source, { current }, { now }, ttlMillis = 1_000)

    @Test
    fun namesOfTheCurrentCompanyByNameElseEmail() = runBlocking {
        assertEquals(mapOf("u-1" to "Anna K.", "u-2" to "boris@a.test"), directory.names())
    }

    @Test
    fun anotherCompanyNeverGetsTheNamesOfTheOneBefore() = runBlocking {
        directory.names()
        current = "b2"
        assertEquals(mapOf("u-7" to "Igor S."), directory.names())
        assertEquals(listOf("a1", "b2"), asked)
    }

    @Test
    fun namesAreCachedUntilTheyAreOld() = runBlocking {
        directory.names()
        now = 999
        directory.names()
        assertEquals(1, asked.size)
        now = 1_000
        directory.names()
        assertEquals(2, asked.size)
    }

    @Test
    fun aFailedReadAnswersWhatIsKnownForThatCompanyOrNothing() = runBlocking {
        directory.names()
        now = 5_000
        failWith = ApiException(ApiErrorCode.NETWORK)
        assertEquals(2, directory.names().size) // stale names of a1 beat no names
        current = "b2"
        assertTrue(directory.names().isEmpty()) // never a1's names for b2
    }

    @Test
    fun withoutACompanyNothingIsAsked() = runBlocking {
        current = null
        assertTrue(directory.names().isEmpty())
        assertTrue(asked.isEmpty())
    }

    @Test
    fun theSessionEndingForgetsTheNames() = runBlocking {
        directory.names()
        directory.ended()
        directory.names()
        assertEquals(2, asked.size)
    }
}
